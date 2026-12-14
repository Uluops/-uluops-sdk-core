/**
 * Authentication strategies for UluOps SDKs
 *
 * Supports four authentication methods:
 * 1. API Key - Bearer token using API key (preferred)
 * 2. Session Token - Token from the ops-uluops-api
 * 3. Email/Password - Login via ops-uluops-api to obtain a session token
 * 4. Service credential - the remote MCP host's `ulsvc_` bearer (mcp-uluops-ai R1). Selected
 *    only by the explicit `serviceCredential` field, never inferred from a value's prefix.
 */

import type { FetchClient } from './fetch-adapter.js';
import type { ConcreteAuthType } from './security-events.js';
import {
  API_KEY_PREFIX,
  MIN_API_KEY_LENGTH,
  SERVICE_CREDENTIAL_PREFIX,
  MIN_DELEGATED_CREDENTIAL_BODY_LENGTH,
} from '../config/constants.js';
import { ClientRefusedError, UnauthorizedError } from '../errors/errors.js';

/**
 * Authentication strategy interface.
 *
 * Implementations handle credential storage and header generation.
 * Use {@link createAuthStrategy} to instantiate the correct strategy
 * from an {@link AuthConfig}.
 */
export interface AuthStrategy {
  /** Return the `Authorization` header value (e.g. `"Bearer <token>"`) */
  getAuthorizationHeader(): string;
  /** Whether the strategy supports token refresh (true for session auth) */
  canRefresh(): boolean;
  /** Refresh the credential (re-login). Throws if not refreshable. */
  refresh(): Promise<void>;
  /** Whether the strategy currently holds a valid credential */
  isAuthenticated(): boolean;
  /** Discriminator for the credential type */
  getType(): ConcreteAuthType;
}

/**
 * Configuration for creating an auth strategy
 */
export interface AuthConfig {
  apiKey?: string;
  /**
   * The remote MCP host's `ulsvc_` service credential (mcp-uluops-ai R1). Selects
   * {@link ServiceCredentialAuth}. Exclusive: combined with `apiKey`, `sessionToken`, `email` or
   * `password`, {@link createAuthStrategy} throws rather than picking one.
   */
  serviceCredential?: string;
  email?: string;
  password?: string;
  sessionToken?: string;
  httpClient?: FetchClient;
  onTokenRefresh?: (token: string) => void;
  /**
   * Clear plaintext password from memory after successful login (CWE-316 mitigation).
   * When `true` (default), the password is nulled after the first successful login,
   * which disables automatic token refresh via re-login on 401.
   * Set to `false` for long-lived unattended sessions (MCP servers, CLI daemons)
   * that need automatic re-authentication.
   */
  clearCredentialsAfterLogin?: boolean;
}

/**
 * Valid API key character pattern (alphanumeric, underscores, hyphens)
 */
const API_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/;

/**
 * API key authentication strategy
 */
export class ApiKeyAuth implements AuthStrategy {
  constructor(private readonly apiKey: string) {
    if (!apiKey) {
      throw new ClientRefusedError('API key is required', { field: 'apiKey' });
    }
    if (!apiKey.startsWith(API_KEY_PREFIX)) {
      throw new ClientRefusedError(`Invalid API key format. Expected prefix: ${API_KEY_PREFIX}`, { field: 'apiKey' });
    }
    if (apiKey.length < MIN_API_KEY_LENGTH) {
      throw new ClientRefusedError(`Invalid API key format. Key too short (min ${MIN_API_KEY_LENGTH} chars)`, { field: 'apiKey', minLength: MIN_API_KEY_LENGTH });
    }
    if (!API_KEY_PATTERN.test(apiKey)) {
      throw new ClientRefusedError('Invalid API key format. Key contains invalid characters', { field: 'apiKey' });
    }
  }

  getAuthorizationHeader(): string {
    return `Bearer ${this.apiKey}`;
  }

  canRefresh(): boolean {
    return false;
  }

  async refresh(): Promise<void> {
    throw new Error('API keys cannot be refreshed');
  }

  isAuthenticated(): boolean {
    return true;
  }

  getType(): 'api_key' {
    return 'api_key';
  }
}

/**
 * Service-credential authentication: the remote MCP host's `ulsvc_` bearer (mcp-uluops-ai R1,
 * spec §6.2).
 *
 * Kept apart from {@link ApiKeyAuth} on purpose. `ApiKeyAuth` still refuses `ulsvc_`, so a
 * service credential pasted where an API key belongs is refused rather than sent; this class is
 * reached only through the explicit `serviceCredential` field. It never refreshes: a 401 means
 * the credential was rotated or revoked, and no re-login exists that could recover it, so
 * `canRefresh()` returns false, as `ApiKeyAuth.canRefresh()` does.
 *
 * The user's `uloa_` access token is not held here. `HttpClient` sends it as
 * `X-Ulu-Access-Token` from its own `accessToken` field; `serviceCredential` alone is the
 * shape the APIs' `GET /auth/service-check` takes.
 */
export class ServiceCredentialAuth implements AuthStrategy {
  constructor(private readonly serviceCredential: string) {
    if (!serviceCredential) {
      throw new ClientRefusedError('Service credential is required', { field: 'serviceCredential' });
    }
    if (typeof serviceCredential !== 'string') {
      throw new ClientRefusedError('Invalid service credential format. Must be a string', { field: 'serviceCredential' });
    }
    if (!serviceCredential.startsWith(SERVICE_CREDENTIAL_PREFIX)) {
      throw new ClientRefusedError(
        `Invalid service credential format. Expected prefix: ${SERVICE_CREDENTIAL_PREFIX}`,
        { field: 'serviceCredential' }
      );
    }
    const minLength = SERVICE_CREDENTIAL_PREFIX.length + MIN_DELEGATED_CREDENTIAL_BODY_LENGTH;
    if (serviceCredential.length < minLength) {
      throw new ClientRefusedError(
        `Invalid service credential format. Too short (min ${minLength} chars)`,
        { field: 'serviceCredential', minLength }
      );
    }
    if (!API_KEY_PATTERN.test(serviceCredential)) {
      throw new ClientRefusedError(
        'Invalid service credential format. Contains invalid characters',
        { field: 'serviceCredential' }
      );
    }
  }

  getAuthorizationHeader(): string {
    return `Bearer ${this.serviceCredential}`;
  }

  canRefresh(): boolean {
    return false;
  }

  async refresh(): Promise<void> {
    throw new Error('Service credentials cannot be refreshed');
  }

  isAuthenticated(): boolean {
    return true;
  }

  getType(): 'service_credential' {
    return 'service_credential';
  }
}

/**
 * Shape of the login endpoint response used internally for token extraction
 */
interface LoginApiResponse {
  data?: {
    data?: {
      sessionToken?: string;
      expiresAt?: string;
    };
  };
}

/**
 * JWT session authentication strategy
 */
export class JwtSessionAuth implements AuthStrategy {
  private sessionToken: string | null;
  private expiresAt: Date | null = null;
  private credentialsCleared = false;
  private readonly hasLoginCredentials: boolean;
  private readonly clearAfterLogin: boolean;

  constructor(
    private readonly httpClient: FetchClient,
    private credentials: { email: string; password: string },
    private readonly onTokenRefresh?: (token: string) => void,
    initialToken?: string,
    clearCredentialsAfterLogin = true,
  ) {
    if (initialToken !== undefined) {
      // Accept any non-empty string — the server may issue JWTs or opaque tokens
      if (typeof initialToken !== 'string' || initialToken.length === 0) {
        throw new ClientRefusedError(
          'Invalid session token: must be a non-empty string.',
          { field: 'sessionToken' }
        );
      }
    }
    this.sessionToken = initialToken ?? null;
    this.hasLoginCredentials = !!(credentials.email && credentials.password);
    this.clearAfterLogin = clearCredentialsAfterLogin;
  }

  /**
   * Login and get a new session token
   */
  async login(): Promise<string> {
    try {
      const response = await this.httpClient.post('/auth/login', {
        email: this.credentials.email,
        password: this.credentials.password,
      });

      const loginData = (response as LoginApiResponse)?.data?.data;

      if (!loginData?.sessionToken) {
        throw new Error('Login response missing sessionToken');
      }

      this.sessionToken = loginData.sessionToken;
      this.expiresAt = loginData.expiresAt ? new Date(loginData.expiresAt) : null;

      this.onTokenRefresh?.(loginData.sessionToken);

      return loginData.sessionToken;
    } finally {
      // CWE-316: clear plaintext password from memory after first login attempt
      // (success or failure) to prevent credential retention on refresh errors.
      // Note: JavaScript has no memset/secure-zero equivalent — the old string
      // remains on the V8 heap until GC reclaims it. Setting to empty string is
      // the best available userland mitigation; true clearance requires native bindings.
      if (this.clearAfterLogin && !this.credentialsCleared) {
        this.credentials = { email: this.credentials.email, password: '' };
        this.credentialsCleared = true;
      }
    }
  }

  getAuthorizationHeader(): string {
    if (!this.sessionToken) {
      throw new UnauthorizedError(
        'Session expired or not authenticated. Call client.login(email, password) to obtain a new session.'
      );
    }
    return `Bearer ${this.sessionToken}`;
  }

  canRefresh(): boolean {
    return this.hasLoginCredentials && !this.credentialsCleared;
  }

  async refresh(): Promise<void> {
    await this.login();
  }

  isAuthenticated(): boolean {
    if (!this.sessionToken) return false;

    if (this.expiresAt && this.expiresAt <= new Date()) {
      this.sessionToken = null;
      return false;
    }

    return true;
  }

  getType(): 'session' {
    return 'session';
  }

  /**
   * Get the current session token (for storage)
   */
  getSessionToken(): string | null {
    return this.sessionToken;
  }

  /**
   * Get the token expiration time
   */
  getExpiresAt(): Date | null {
    return this.expiresAt;
  }

  /**
   * Clear the session (logout) and any stored credentials
   */
  clearSession(): void {
    this.sessionToken = null;
    this.expiresAt = null;
    if (!this.credentialsCleared) {
      this.credentials = { email: this.credentials.email, password: '' };
      this.credentialsCleared = true;
    }
  }
}

/**
 * Create an auth strategy from config
 */
export function createAuthStrategy(config: AuthConfig): AuthStrategy {
  // Service credential: explicit and exclusive. No priority order applies to it, because a
  // config that names both a delegation credential and a user credential has no single meaning,
  // and silently preferring one would send a request as a principal the caller did not intend.
  if (config.serviceCredential !== undefined) {
    // Present means conflicting, even as '': the caller named two credentials, and an empty one
    // is a misconfiguration to surface, not a value to ignore (review p1a1-r1).
    const others = (['apiKey', 'sessionToken', 'email', 'password'] as const).filter(
      (k) => config[k] !== undefined
    );
    if (others.length > 0) {
      throw new ClientRefusedError(
        `serviceCredential cannot be combined with ${others.join(', ')}; pass one credential`,
        { field: 'serviceCredential' }
      );
    }
    return new ServiceCredentialAuth(config.serviceCredential);
  }

  // Priority 1: API key
  if (config.apiKey) {
    return new ApiKeyAuth(config.apiKey);
  }

  const clearCreds = config.clearCredentialsAfterLogin ?? true;

  // Priority 2: Session token (already logged in)
  // Pass email/password through when available so refresh can re-login
  if (config.sessionToken && config.httpClient) {
    return new JwtSessionAuth(
      config.httpClient,
      { email: config.email ?? '', password: config.password ?? '' },
      config.onTokenRefresh,
      config.sessionToken,
      clearCreds,
    );
  }

  // Priority 3: Email/password for session auth
  if (config.email && config.password && config.httpClient) {
    return new JwtSessionAuth(config.httpClient, { email: config.email, password: config.password }, config.onTokenRefresh, undefined, clearCreds);
  }

  throw new ClientRefusedError(
    'No valid credentials provided. ' +
    'Set ULUOPS_API_KEY env var, or pass one of: apiKey, sessionToken, or email/password to the constructor. ' +
    'Priority: apiKey > sessionToken > email/password. ' +
    'Generate an API key at https://app.uluops.ai/settings/api-keys'
  );
}
