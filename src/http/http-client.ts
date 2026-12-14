import { parseResponseContext, attachResponseContext, type WithResponseContext } from './response-context.js';
/**
 * HTTP client for UluOps APIs using native fetch
 *
 * Single class with config object pattern. Each SDK creates a subclass
 * that passes SDK-specific defaults (baseUrl, sdkName, loggerPrefix, etc.).
 *
 * Architecture note — internal concern seams and decomposition trajectory:
 * The single HttpClient class deliberately concentrates five concern seams
 * that are cheap to keep together while the surface is stable:
 *
 *   1. Auth orchestration — credential selection, Authorization header
 *      injection, session-token refresh deduplication (runWithResilience +
 *      attemptTokenRefresh + AuthStrategy).
 *   2. Retry-backoff resilience loop — transient-error classification,
 *      exponential backoff with Retry-After, onRetry callback
 *      (runWithResilience + shouldRetryTransient + calculateBackoff*).
 *   3. Redirect + transport validation — redirect rejection at both origins
 *      (assertNotRedirect), base-URL HTTPS enforcement (validateBaseUrl),
 *      header injection prevention (validateHeaders).
 *   4. Request building — URL construction, query-param serialization,
 *      body serialization, header merging (buildRequestUrl, executeFetch,
 *      doFetchCore).
 *   5. Security-event emission — structured, routable telemetry channel for
 *      auth failures, redirect blocks, token refresh failures, and strategy
 *      swaps (emitSecurityEvent, onSecurityEvent handler).
 *
 * If decomposition becomes warranted (e.g., the retry loop needs an
 * injectable policy, or auth orchestration needs to be unit-tested without
 * a live fetch), split along these seams: AuthOrchestrator (1), ResiliencePolicy
 * (2), TransportValidator (3), RequestBuilder (4), SecurityChannel (5). The
 * seams are already implicit in the private-method grouping — no structural
 * change is needed before that split.
 */

import { isIP, isIPv4 } from 'node:net';
import {
  DEFAULT_TIMEOUT,
  MAX_TIMEOUT_MS,
  DEFAULT_RETRY_COUNT,
  BACKOFF_BASE_MS,
  MAX_BACKOFF_MS,
  JITTER_MIN,
  JITTER_MAX,
  ACCESS_TOKEN_PREFIX,
  MIN_DELEGATED_CREDENTIAL_BODY_LENGTH,
} from '../config/constants.js';
import {
  SdkApiError,
  createErrorFromStatus,
  NetworkError,
  RedirectError,
  TimeoutError,
  UnauthorizedError,
  RateLimitError,
  ServiceUnavailableError,
  ClientRefusedError,
} from '../errors/errors.js';
import { createAuthStrategy, type AuthStrategy, type AuthConfig } from './auth-strategy.js';
import type { FetchClient } from './fetch-adapter.js';
import type { AuthType, SecurityEvent, SecurityEventHandler } from './security-events.js';
import { createLogger, type Logger } from '../utils/logger.js';
import { sleep, parseRateLimitHeaders, type RateLimitInfo } from '../utils/helpers.js';

export interface RequestOptions {
  params?: object;
  retries?: number;
  retryMutations?: boolean;
  headers?: Record<string, string>;
  skipAuth?: boolean;
  rawEnvelope?: boolean;
  withResponseContext?: boolean;
}

/**
 * HTTP client configuration
 */
export interface HttpClientConfig {
  /** Base URL for API requests */
  baseUrl: string;
  /** Separate base URL for auth endpoints (e.g., registry delegates auth to ops API) */
  authBaseUrl?: string;
  /** SDK name for User-Agent header (e.g., '@uluops/ops-sdk') */
  sdkName: string;
  /** SDK version for User-Agent header */
  sdkVersion: string;
  /** Logger prefix (e.g., '[ops-sdk:http]') */
  loggerPrefix: string;
  /**
   * Request timeout in ms (default 30000). Must be greater than 0 and at most `MAX_TIMEOUT_MS`
   * (2^31-1); anything else, including NaN and Infinity, throws `ClientRefusedError` at construction.
   */
  timeout?: number;
  /** Total attempts per request, not re-tries (default 3: one try plus up to two retries). Floored at 1. */
  retries?: number;
  /** Enable debug logging */
  debug?: boolean;
  /** Extra default headers beyond Content-Type and User-Agent */
  defaultHeaders?: Record<string, string>;
  /** Auth credentials */
  apiKey?: string;
  email?: string;
  password?: string;
  sessionToken?: string;
  onTokenRefresh?: (token: string) => void;
  /**
   * Called when the rate limit remaining drops below the threshold ratio.
   * Fires at most once per threshold crossing (resets when remaining recovers).
   * @param info - Current rate limit state from response headers
   */
  onRateLimitApproaching?: (info: RateLimitInfo) => void;
  /**
   * Ratio of remaining/limit below which `onRateLimitApproaching` fires.
   * Default: 0.1 (10% remaining).
   */
  rateLimitThreshold?: number;
  /**
   * Called before each retry attempt. Receives the attempt number, max attempts,
   * the error that triggered the retry, and the backoff delay in ms.
   * Fires for both transient HTTP errors and network errors.
   */
  onRetry?: (info: { attempt: number; maxAttempts: number; error: Error; delayMs: number }) => void;
  /**
   * Called when a security-relevant event occurs — a rejected credential
   * (`auth_failure`), a blocked upstream redirect (`redirect_rejected`), a
   * failed token refresh (`token_refresh_failed`), or a live credential swap
   * (`auth_strategy_replaced`). Gives the embedding application a single,
   * structured, routable telemetry channel instead of scraping free-text logs
   * or classifying thrown errors.
   *
   * Fired best-effort: the handler is not awaited, and a handler that throws is
   * caught and logged — it never propagates into request flow. See
   * {@link SecurityEvent} for the payload union.
   */
  onSecurityEvent?: SecurityEventHandler;
  /**
   * The end user's IPv4 address, sent as `X-Forwarded-For` on every request, for a server that
   * calls the API on a user's behalf (mcp-uluops-ai spec §6.2: the remote MCP host forwards the
   * caller's address so the API's per-address limits key per caller). Dotted-quad IPv4 only;
   * anything else throws at construction. A caller-supplied `X-Forwarded-For`, in
   * `defaultHeaders` or in any per-request `headers`, is refused: this field is the only way
   * to set it.
   */
  forwardedFor?: string;
  /**
   * The remote MCP host's `ulsvc_` service credential (mcp-uluops-ai R1, spec §6.2), sent as
   * `Authorization: Bearer ulsvc_…` through `ServiceCredentialAuth`. Exclusive with `apiKey`,
   * `sessionToken`, `email` and `password`: combining them throws. Never refreshed.
   */
  serviceCredential?: string;
  /**
   * The delegated user's `uloa_` access token, sent as `X-Ulu-Access-Token` beside the service
   * credential. Requires `serviceCredential`; without it, it throws at construction. It is sent
   * only on requests that carry the service credential, so `skipAuth` drops it too. A
   * caller-supplied `X-Ulu-Access-Token`, in `defaultHeaders` or in any per-request `headers`,
   * in any letter case, is refused: this field is the only way to set it.
   */
  accessToken?: string;
}

/**
 * Options for {@link HttpClient.requestStream}.
 */
export interface RequestStreamOptions {
  /** Query parameters as key-value pairs */
  params?: object;
  /** Extra request headers (merged over defaults) */
  headers?: Record<string, string>;
  /** Bypass the Authorization header for this request */
  skipAuth?: boolean;
  /** Total attempts for this request, floored at 1 (overrides the client default; retries only ever happen before headers) */
  retries?: number;
  /** Allow transient retry for non-GET methods (idempotent endpoints only) */
  retryMutations?: boolean;
  /**
   * Cancels the request at any point in its lifecycle — including body reads
   * that happen long after the transport's own timeout has been released at
   * handoff. This is the only way to bound a streaming body: thread a signal
   * and abort it (e.g. from an idle watchdog) if the stream stalls.
   *
   * Pass a FRESH signal per stream (one AbortController per request). The
   * signal is composed into the fetch via `AbortSignal.any` for the body's
   * full lifetime; sharing one long-lived controller across a pool of streams
   * accumulates dependents on that source signal for as long as their bodies
   * are unconsumed.
   */
  signal?: AbortSignal;
}

/**
 * Keys stripped from error details to prevent leaking server internals.
 * Defense-in-depth: the API error handlers already sanitize responses,
 * but this catches leakage through ApiError.details if a developer
 * passes raw error fields through.
 *
 * Categories:
 * - Stack traces: stack, trace, stackTrace
 * - Database internals: query, sql, sqlMessage, sqlState, table, column,
 *   constraint (MySQL/Postgres leakage via raw error passthrough)
 * - System internals: errno, syscall, hostname, address, port, pid, path
 * - Framework internals: internal, cause, original, source, raw
 *
 * This is defense-in-depth: the API error handlers already sanitize responses
 * server-side. This client-side list catches leakage through ApiError.details
 * if a developer passes raw error fields through. A static list will miss keys
 * from new ORMs or frameworks — accept this tradeoff over pattern-matching
 * heuristics that risk false positives on legitimate detail fields.
 *
 * Last reviewed: 2026-05-23 (expanded from v0.1.0 MySQL-only list)
 */
const REDACTED_DETAIL_KEYS = new Set([
  // Stack traces
  'stack', 'trace', 'stackTrace',
  // Database internals (MySQL, Postgres, SQLite)
  'query', 'sql', 'sqlMessage', 'sqlState', 'table', 'column', 'constraint',
  // System/OS internals
  'errno', 'syscall', 'hostname', 'address', 'port', 'pid', 'path',
  // Framework/error-chain internals
  'internal', 'cause', 'original', 'source', 'raw',
]);

/**
 * Type guard: value is a non-null object with string-keyed properties
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Safely extract error fields from an unknown API response body
 */
function extractErrorBody(
  data: unknown
): { code?: string; message?: string; details?: Record<string, unknown>; requestId?: string } | undefined {
  if (!isRecord(data) || !('error' in data)) return undefined;
  const error = data.error;
  if (!isRecord(error)) return undefined;
  // API validation errors use `errors` (Zod issues), other errors use `details`
  const details = isRecord(error.details)
    ? error.details
    : Array.isArray(error.errors)
      ? { errors: error.errors }
      : undefined;

  return {
    code: typeof error.code === 'string' ? error.code : undefined,
    message: typeof error.message === 'string' ? error.message : undefined,
    details,
    requestId: typeof error.requestId === 'string' ? error.requestId : undefined,
  };
}

/**
 * Type guard for the standard API response envelope `{ data: T }`
 */
function isDataEnvelope(value: unknown): value is { data: unknown } {
  return value !== null && typeof value === 'object' && 'data' in value;
}

/**
 * HTTP client for UluOps APIs using native fetch
 */
export class HttpClient {
  private readonly baseUrl: string;
  private readonly authBaseUrl: string;
  private readonly timeout: number;
  private authStrategy: AuthStrategy | null;
  private readonly logger: Logger;
  private readonly retries: number;
  private readonly defaultHeaders: Record<string, string>;
  /** `uloa_` token sent as `X-Ulu-Access-Token` while the strategy is {@link delegationStrategy}. */
  private readonly accessToken: string | null;
  /**
   * The `ServiceCredentialAuth` this client built from `serviceCredential`, or null. The access
   * token rides only beside this exact instance (review p1a1-r1): a `setAuthStrategy` swap to any
   * other strategy, including a different service credential or a custom strategy reporting the
   * same type, stops it.
   */
  private readonly delegationStrategy: AuthStrategy | null;
  private lastRateLimitInfo: RateLimitInfo | null = null;
  private refreshPromise: Promise<void> | null = null;
  private readonly onRateLimitApproaching?: (info: RateLimitInfo) => void;
  private readonly rateLimitThreshold: number;
  private rateLimitWarningFired = false;
  private readonly onRetry?: (info: { attempt: number; maxAttempts: number; error: Error; delayMs: number }) => void;
  private readonly onSecurityEvent?: SecurityEventHandler;

  /**
   * @throws {ClientRefusedError} If `baseUrl` or `authBaseUrl` is not an absolute URL, carries
   *   user credentials, or uses HTTP for a non-loopback, non-RFC1918 host; if a `defaultHeaders`
   *   name or value is malformed or sets `X-Forwarded-For` or `X-Ulu-Access-Token`; if
   *   `forwardedFor` is not a dotted-quad IPv4 address; if `timeout` is out of range; if the
   *   credentials are missing, malformed or combine `serviceCredential` with another credential;
   *   or if `accessToken` is malformed or set without `serviceCredential`.
   */
  constructor(config: HttpClientConfig) {
    this.logger = createLogger(config.loggerPrefix, config.debug ?? false);
    this.retries = config.retries ?? DEFAULT_RETRY_COUNT;
    this.onRateLimitApproaching = config.onRateLimitApproaching;
    this.rateLimitThreshold = config.rateLimitThreshold ?? 0.1;
    this.onRetry = config.onRetry;
    this.onSecurityEvent = config.onSecurityEvent;
    this.baseUrl = config.baseUrl;
    this.authBaseUrl = config.authBaseUrl ?? config.baseUrl;
    HttpClient.validateBaseUrl(this.baseUrl);
    if (this.authBaseUrl !== this.baseUrl) {
      HttpClient.validateBaseUrl(this.authBaseUrl);
    }
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT;
    // Node's setTimeout turns a delay of 0 or less, above 2^31-1, NaN or Infinity into 1 ms, so any
    // of them aborts every request at once with a TimeoutError naming a time that was never waited
    // (consumer-validate run #7 found -1 accepted). Refuse them here, where the cause is visible.
    // The comparison coerces as before: a numeric string from a JS caller still works, and a value
    // between 0 and 1 runs as 1 ms, which is what it asked for give or take the timer's floor.
    if (!(this.timeout > 0 && this.timeout <= MAX_TIMEOUT_MS)) {
      throw new ClientRefusedError(
        `Invalid timeout: ${String(config.timeout)} (expected milliseconds greater than 0 and at most ${MAX_TIMEOUT_MS})`,
        { field: 'timeout' }
      );
    }
    HttpClient.validateHeaders(config.defaultHeaders);
    HttpClient.refuseForwardedFor(config.defaultHeaders);
    if (config.forwardedFor !== undefined && !isIPv4(config.forwardedFor)) {
      throw new ClientRefusedError('Invalid forwardedFor: must be a dotted-quad IPv4 address', { field: 'forwardedFor' });
    }
    this.defaultHeaders = {
      'Content-Type': 'application/json',
      'User-Agent': `${config.sdkName}/${config.sdkVersion}`,
      ...config.defaultHeaders,
      ...(config.forwardedFor !== undefined ? { 'X-Forwarded-For': config.forwardedFor } : {}),
    };

    if (config.accessToken !== undefined) {
      if (config.serviceCredential === undefined) {
        throw new ClientRefusedError(
          'accessToken requires serviceCredential: the API accepts a delegated access token only beside the service credential',
          { field: 'accessToken' }
        );
      }
      HttpClient.validateAccessToken(config.accessToken);
    }
    this.accessToken = config.accessToken ?? null;

    // Create auth strategy if credentials provided. `serviceCredential` counts when it is merely
    // present (even ''), so an empty value reaches ServiceCredentialAuth and is refused there
    // rather than silently building an unauthenticated client.
    const hasCredentials =
      config.serviceCredential !== undefined || config.apiKey || config.sessionToken || (config.email && config.password);
    if (hasCredentials) {
      const authConfig: AuthConfig = {
        serviceCredential: config.serviceCredential,
        apiKey: config.apiKey,
        email: config.email,
        password: config.password,
        sessionToken: config.sessionToken,
        httpClient: this.createFetchClient(),
        onTokenRefresh: config.onTokenRefresh,
      };
      this.authStrategy = createAuthStrategy(authConfig);
    } else {
      this.authStrategy = null;
    }
    this.delegationStrategy = config.serviceCredential !== undefined ? this.authStrategy : null;
  }

  /**
   * Create a minimal FetchClient for auth strategy use (login/refresh).
   * Uses authBaseUrl for authentication endpoints.
   */
  createFetchClient(): FetchClient {
    return {
      post: async <T>(url: string, body: object) => {
        const fullUrl = this.buildAuthUrl(url);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);

        let response: Response | undefined;
        try {
          response = await fetch(fullUrl, {
            method: 'POST',
            headers: this.defaultHeaders,
            body: JSON.stringify(body),
            signal: controller.signal,
            redirect: 'manual',
          });

          // Reject redirects before touching the response. This is the login/
          // refresh POST — its body carries email+password or a refresh token,
          // which a followed cross-origin redirect would replay. This site hits
          // authBaseUrl, so report that origin (not baseUrl).
          this.assertNotRedirect(response, this.authBaseUrl);

          if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw this.createHttpError(response.status, data, response.headers);
          }

          const data = await response.json();
          return { data } as { data: { data: T } };
        } catch (error) {
          const mapped = this.handleFetchError(error);
          attachResponseContext(mapped, response ? parseResponseContext(response.headers) : null);
          throw mapped;
        } finally {
          clearTimeout(timeoutId);
        }
      },
    };
  }

  /**
   * Make an authenticated request with retry support
   *
   * By default, only GET requests are retried on transient errors.
   * Set `retryMutations: true` in options to also retry POST/PUT/DELETE
   * (only use this for idempotent endpoints).
   *
   * @remarks
   * The generic parameter `T` is asserted at the JSON boundary, not validated
   * at runtime. This matches the convention used by axios, ky, and got. If you
   * need runtime guarantees that the response matches `T`, parse the result
   * yourself with a Zod schema after the call:
   *
   * ```ts
   * const data = FooSchema.parse(await client.get<unknown>('/foo'));
   * ```
   *
   * The SDK does not accept caller-supplied schemas. Earlier versions exposed
   * an `options.schema` parameter that invoked `.parse()` internally; this was
   * removed because the structural type accepted any object with a `parse`
   * method, creating a code-execution primitive when the schema was supplied
   * by an untrusted source. See CHANGELOG 0.11.0.
   *
   * **204 No Content:** Returns `undefined as T`. Callers expecting a 204
   * should type as `request<void>(...)` or handle the undefined case.
   *
   * @throws {ClientRefusedError} Before sending, if `endpoint` holds a dot segment (`.` or `..`,
   *   percent-encoded or not), malformed percent-encoding, or a path the URL parser would change,
   *   or if `headers` sets `X-Forwarded-For` or `X-Ulu-Access-Token` (use the client's
   *   `forwardedFor` / `accessToken` options).
   */
  request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', endpoint: string, data: object | undefined, options: RequestOptions & { withResponseContext: true }): Promise<WithResponseContext<T>>;
  request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', endpoint: string, data?: object, options?: RequestOptions & { withResponseContext?: false }): Promise<T>;
  request<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', endpoint: string, data: object | undefined, options: RequestOptions): Promise<T | WithResponseContext<T>>;
  async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', endpoint: string,
    data?: object, options?: RequestOptions
  ): Promise<T | WithResponseContext<T>> {
    const maxAttempts = Math.max(1, options?.retries ?? this.retries);
    const canRetry = method === 'GET' || (options?.retryMutations === true);
    return this.runWithResilience(method, endpoint, canRetry, maxAttempts, (refreshAttempted) =>
      this.doFetch<T>(method, endpoint, data, options, refreshAttempted)
    );
  }

  /**
   * The shared attempt loop: transient-error retry with backoff/Retry-After,
   * deduplicated 401 token refresh, and retry callbacks — generalized over
   * "produce a result" so the buffered path (`request` -> parsed JSON) and the
   * streaming path (`requestStream` -> unconsumed `Response`) share one
   * resilience implementation instead of the streaming path joining
   * `requestRaw`/`requestBinary` in the no-resilience tier.
   *
   * Every retry this loop can issue happens while `attemptOnce` is still
   * pending — i.e., strictly before a `Response` body is handed to any caller.
   * Once an attempt resolves, the loop returns and never retries again.
   */
  private async runWithResilience<R>(
    method: string,
    endpoint: string,
    canRetry: boolean,
    maxAttempts: number,
    attemptOnce: (refreshAttempted: boolean) => Promise<R>
  ): Promise<R> {
    // `retries` is the retry budget; the caller floors the attempt count at 1 so
    // that `retries: 0` still makes one attempt (and surfaces the real error,
    // e.g. NetworkError) rather than skipping the loop entirely and throwing a
    // bare `Error('Request failed')` with no context.
    let lastError: Error | null = null;
    let refreshAttempted = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await attemptOnce(refreshAttempted);
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error), { cause: error });

        if (this.shouldRetryTransient(lastError, canRetry, attempt, maxAttempts)) {
          const delay = this.calculateBackoffWithRetryAfter(lastError, attempt);
          this.logger.warn(`Attempt ${attempt}/${maxAttempts} failed (${lastError.message}), retrying after ${delay}ms`);
          this.onRetry?.({ attempt, maxAttempts, error: lastError, delayMs: delay });
          await sleep(delay);
          continue;
        }

        // Token refresh: attempt to refresh the token on 401 errors.
        // For GET requests, retry automatically after refresh.
        // For mutations (POST/PUT/PATCH/DELETE), only retry after refresh
        // if retryMutations is enabled — a server that partially processes
        // before returning 401 would cause silent double-execution.
        if (!refreshAttempted && await this.attemptTokenRefresh(lastError)) {
          refreshAttempted = true;
          if (canRetry) {
            continue;
          }
          // Mutation without retryMutations: refresh succeeded but we
          // don't retry the request — caller should handle the retry
          // decision for non-idempotent operations.
          this.logger.warn(
            `Token refreshed but ${method} ${endpoint} not retried (mutation). ` +
            `Set retryMutations: true for idempotent mutation endpoints.`
          );
          throw lastError;
        }

        throw lastError;
      }
    }

    throw lastError ?? new Error('Request failed');
  }

  /**
   * Determine whether a transient error should be retried
   */
  private shouldRetryTransient(
    error: Error,
    canRetry: boolean,
    attempt: number,
    maxAttempts: number
  ): boolean {
    return (
      canRetry &&
      error instanceof SdkApiError &&
      error.isRetryable() &&
      attempt < maxAttempts
    );
  }

  /**
   * Attempt a token refresh on 401 errors (deduplicated).
   * Returns true if refresh succeeded and the request should be retried.
   */
  private async attemptTokenRefresh(error: Error): Promise<boolean> {
    if (!(error instanceof UnauthorizedError)) return false;
    if (!this.authStrategy?.canRefresh()) {
      if (this.authStrategy?.getType() === 'session') {
        this.logger.debug(
          'Token refresh skipped — credentials were cleared after login (CWE-316 mitigation). ' +
          'Set clearCredentialsAfterLogin: false for long-lived sessions that need automatic re-authentication.'
        );
        // Throw a new error with enriched context rather than mutating the
        // original — direct message mutation bypasses sanitizeForDisplay in
        // toJSON(), which only sanitizes the details field.
        throw new UnauthorizedError(
          'Session token expired and automatic refresh is unavailable — ' +
          'credentials were cleared after login. Call login() again to re-authenticate.'
        );
      }
      return false;
    }

    try {
      this.logger.debug('Token expired, attempting refresh...');
      if (!this.refreshPromise) {
        this.refreshPromise = this.authStrategy.refresh().finally(() => {
          this.refreshPromise = null;
        });
      }
      await this.refreshPromise;
      return true;
    } catch (refreshError) {
      // warn, not debug: a refresh FAILURE (expired/revoked/stolen credential
      // rejected at re-auth) is security-relevant and must be visible in
      // production, where debug is off. The attempt log above stays at debug to
      // avoid noise on every healthy token expiry. refreshError.message is
      // sanitized at construction (createErrorFromStatus/NetworkError), so no
      // credential can reach this line.
      this.logger.warn(
        `Token refresh failed: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`
      );
      this.emitSecurityEvent({
        type: 'token_refresh_failed',
        timestamp: new Date().toISOString(),
        message: 'Session token refresh (re-login) failed — the session credential was rejected at re-authentication.',
        authType: 'session',
        // Carry the server correlation id when the refresh failed with a server
        // error that has one (already control-char stripped at SdkApiError
        // construction); undefined for network failures or malformed responses.
        requestId: refreshError instanceof SdkApiError ? refreshError.requestId : undefined,
      });
      return false;
    }
  }

  /**
   * Build a URL with query parameters applied
   */
  private buildRequestUrl(
    endpoint: string,
    method: string,
    data?: object,
    params?: object
  ): URL {
    const url = new URL(this.buildUrl(endpoint));
    const queryParams = method === 'GET' ? data : params;
    if (queryParams) {
      for (const [key, value] of Object.entries(queryParams)) {
        if (value === undefined || value === null) {
          continue;
        }
        if (Array.isArray(value)) {
          for (const item of value) {
            url.searchParams.append(key, String(item));
          }
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url;
  }

  /**
   * Parse a JSON response body, unwrap the `{ data: T }` envelope, and return T
   */
  private parseJsonEnvelope<T>(text: string, status: number, method: string, endpoint: string): T {
    let responseData: unknown;
    try {
      responseData = JSON.parse(text);
    } catch {
      throw new SdkApiError(status, `Invalid JSON response from ${method} ${endpoint}`);
    }

    if (!isDataEnvelope(responseData)) {
      throw new SdkApiError(
        status,
        `Unexpected API response format: expected { data: ... } wrapper but received ${
          responseData === null ? 'null' : typeof responseData
        }`
      );
    }
    // SAFETY: `as T` — the generic is asserted at the JSON boundary, not validated
    // at runtime. This matches the convention used by axios/ky/got. For runtime
    // guarantees, callers should parse the result with a Zod schema themselves:
    // `FooSchema.parse(await client.get<unknown>('/foo'))`.
    return responseData.data as T;
  }

  /**
   * The pre-body core of a resilient request: URL build, header merge + auth,
   * fetch with `redirect: 'manual'`, redirect rejection, rate-limit tracking,
   * and the full non-2xx error path (including the 401 guidance and the
   * refresh-gated `auth_failure` emission). Returns the 2xx `Response` with its
   * body UNREAD, plus a release handle for the timeout.
   *
   * Timeout ownership: the core creates the controller/timer; the caller
   * decides how long the timeout covers by choosing when to call `release`.
   * The buffered wrapper (`doFetch`) releases after body read, preserving the
   * historical body-covering timeout exactly; the streaming path
   * (`requestStream`) releases at handoff, so the timeout covers
   * time-to-headers only. `release` is idempotent (double-clear safe) and is
   * always invoked internally on the error path, since no handle escapes when
   * this method throws.
   *
   * A caller-supplied `AbortSignal` (streaming cancellation) is composed with
   * the internal timer via `AbortSignal.any` — it participates in the fetch for
   * its full lifetime, including body reads that happen long after the timer is
   * released. A pre-headers abort that came from the caller's signal (not the
   * timer) propagates as the abort error itself rather than being mislabeled
   * a TimeoutError.
   */
  private async doFetchCore(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    endpoint: string,
    data?: object,
    options?: { params?: object; headers?: Record<string, string>; skipAuth?: boolean; signal?: AbortSignal },
    refreshAttempted = false
  ): Promise<{ response: Response; releaseTimeout: () => void }> {
    const url = this.buildRequestUrl(endpoint, method, data, options?.params);

    const headers = this.mergeRequestHeaders(options?.headers);
    if (!options?.skipAuth) this.applyAuthHeaders(headers);

    const body = method !== 'GET' ? JSON.stringify(data) : undefined;
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeout);
    let released = false;
    const releaseTimeout = (): void => {
      if (released) return;
      released = true;
      clearTimeout(timeoutId);
    };
    const signal = options?.signal
      ? HttpClient.composeAbortSignals(controller.signal, options.signal)
      : controller.signal;

    // Visible to the catch below: a post-receipt failure (e.g. a throwing
    // consumer rate-limit callback) must not strand a delivered 2xx body —
    // an unread streaming body pins the socket until GC.
    let response: Response | undefined;
    try {
      response = await fetch(url.toString(), {
        method,
        headers,
        body,
        signal,
        redirect: 'manual',
      });

      this.assertNotRedirect(response, this.baseUrl);

      this.logger.debug(`${method} ${endpoint} -> ${response.status}`);
      this.lastRateLimitInfo = parseRateLimitHeaders(response.headers);
      this.checkRateLimitThreshold();

      if (!response.ok) {
        if (response.status === 401) {
          if (!this.authStrategy) {
            throw new UnauthorizedError(
              'No credentials configured. Set ULUOPS_API_KEY environment variable, ' +
              'pass apiKey to the constructor, or provide sessionToken.'
            );
          }
          // Credentials were sent but the server rejected them. Preserve the
          // server's (sanitized) reason via createHttpError, then augment it with
          // actionable guidance that names the credential type and distinguishes
          // this from the no-credentials case. The appended text is hand-crafted
          // (no server data), so wrapping the sanitized base message introduces
          // no credential-leak path.
          const errorData = await response.json().catch(() => ({}));
          const base = this.createHttpError(response.status, errorData, response.headers);
          const serverMsg =
            base.message && base.message !== `HTTP ${response.status}` ? base.message : null;
          const guidance =
            `the provided ${this.rejectedCredentialLabel()} was rejected (401) — ` +
            'it may be expired, revoked, or invalid. Verify the credential and its access to this resource.';
          // Emit auth_failure only when THIS 401 will NOT be transparently
          // recovered. A refresh helps only if the strategy can refresh AND we
          // have not already spent our one refresh on this request — hence the
          // `refreshAttempted` guard, not a bare `canRefresh()`. Cases:
          //   - api key / session with no refresh path (canRefresh() false) -> emit.
          //   - refreshable session, first 401, refresh not yet tried -> suppress
          //     (the re-login owns the outcome: silent on success, or
          //     token_refresh_failed on failure — no double-signal).
          //   - refreshable session, 401 AFTER a successful refresh
          //     (refreshAttempted true, refresh won't be retried) -> emit. Without
          //     the refreshAttempted guard this second, genuinely-unrecoverable
          //     401 would emit nothing at all (silent channel), which is worst for
          //     a long-lived non-clearing session (clearCredentialsAfterLogin:false).
          if (!this.authStrategy.canRefresh() || refreshAttempted) {
            this.emitSecurityEvent({
              type: 'auth_failure',
              timestamp: new Date().toISOString(),
              message: `Server rejected the ${this.rejectedCredentialLabel()} with 401.`,
              authType: this.authStrategy.getType(),
              ...(this.sendsAccessToken() ? { accessTokenSent: true as const } : {}),
              statusCode: response.status,
              requestId: base.requestId,
            });
          }
          throw new UnauthorizedError(
            serverMsg ? `${serverMsg} — ${guidance}` : `Authentication failed: ${guidance}`,
            base.requestId,
          );
        }
        const errorData = await response.json().catch(() => ({}));
        throw this.createHttpError(response.status, errorData, response.headers);
      }

      // CONTRACT: every caller of doFetchCore MUST invoke releaseTimeout on
      // this success path (doFetch: finally after body read; requestStream: at
      // handoff) — a forgotten release leaks the timer AND lets it fire
      // mid-body-read, aborting a handed-off stream.
      return { response, releaseTimeout };
    } catch (error) {
      releaseTimeout();
      // Drain-on-error: if a response was received but this attempt is failing
      // (redirect rejection leaves a null/opaque body; a consumer callback
      // throwing after a 2xx leaves a LIVE body), cancel it so the socket is
      // returned. No-op when the body was already consumed (error-envelope
      // paths call response.json()) or never existed.
      if (response && !response.bodyUsed) {
        void response.body?.cancel().catch(() => {});
      }
      // A caller-initiated cancellation is not a timeout: propagate the abort
      // as-is instead of letting handleFetchError map it to TimeoutError. Only
      // reachable on the streaming path — buffered callers pass no signal.
      if (
        !timedOut &&
        options?.signal?.aborted &&
        error instanceof DOMException &&
        error.name === 'AbortError'
      ) {
        throw error;
      }
      if (error instanceof SdkApiError) {
        this.logger.debug(`${method} ${endpoint} -> ${error.statusCode ?? 'ERROR'}`);
      }
      const mapped = this.handleFetchError(error);
      attachResponseContext(mapped, response ? parseResponseContext(response.headers) : null);
      throw mapped;
    }
  }

  /**
   * Execute a fetch request and buffer/parse the JSON body.
   * The timeout covers the body read (released in `finally`, after `text()`),
   * exactly as before the doFetchCore extraction.
   */
  private async doFetch<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    endpoint: string,
    data?: object,
    options?: RequestOptions,
    refreshAttempted = false
  ): Promise<T | WithResponseContext<T>> {
    const { response, releaseTimeout } = await this.doFetchCore(
      method,
      endpoint,
      data,
      options,
      refreshAttempted
    );

    const context = parseResponseContext(response.headers);
    const wrap = (data: T): T | WithResponseContext<T> => options?.withResponseContext ? { data, context } : data;
    try {
      if (response.status === 204) {
        // SAFETY: `as T` — 204 No Content has no body; callers should type as `request<void>(...)`
        return wrap(undefined as T);
      }

      const text = await response.text();
      if (!text) {
        // SAFETY: `as T` — empty body equivalent to 204; see above
        return wrap(undefined as T);
      }

      if (options?.rawEnvelope) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new SdkApiError(response.status, `Invalid JSON response from ${method} ${endpoint}`);
        }
        return wrap(parsed as T);
      }

      return wrap(this.parseJsonEnvelope<T>(text, response.status, method, endpoint));
    } catch (error) {
      if (error instanceof SdkApiError) {
        this.logger.debug(`${method} ${endpoint} -> ${error.statusCode ?? 'ERROR'}`);
      }
      const mapped = this.handleFetchError(error);
      attachResponseContext(mapped, context);
      throw mapped;
    } finally {
      releaseTimeout();
    }
  }

  /**
   * Low-level fetch primitive shared by requestRaw and requestBinary.
   * Handles URL building, auth headers, timeout, and error mapping.
   */
  private async executeFetch(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    endpoint: string,
    options?: {
      params?: object;
      headers?: Record<string, string>;
      body?: string;
      removeContentType?: boolean;
      skipAuth?: boolean;
    }
  ): Promise<Response> {
    const url = new URL(this.buildUrl(endpoint));
    if (options?.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers = this.mergeRequestHeaders(options?.headers);
    if (options?.removeContentType) {
      delete headers['Content-Type'];
    }
    if (!options?.skipAuth) this.applyAuthHeaders(headers);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    let response: Response | undefined;
    try {
      response = await fetch(url.toString(), {
        method,
        headers,
        body: options?.body,
        signal: controller.signal,
        redirect: 'manual',
      });

      this.assertNotRedirect(response, this.baseUrl);

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const httpError = this.createHttpError(response.status, errorData, response.headers);
        // requestRaw/requestBinary run through here and do NOT refresh on 401 (no
        // resilience features — see their JSDoc), so a 401 is always a terminal,
        // unrecoverable rejection. Emit auth_failure for parity with doFetch so the
        // security channel is not blind to credential rejection on these public
        // methods. No refreshAttempted gate needed — there is no refresh path here.
        if (response.status === 401 && this.authStrategy) {
          this.emitSecurityEvent({
            type: 'auth_failure',
            timestamp: new Date().toISOString(),
            message: `Server rejected the ${this.rejectedCredentialLabel()} with 401.`,
            authType: this.authStrategy.getType(),
            ...(this.sendsAccessToken() ? { accessTokenSent: true as const } : {}),
            statusCode: response.status,
            requestId: httpError.requestId,
          });
        }
        throw httpError;
      }

      return response;
    } catch (error) {
      const mapped = this.handleFetchError(error);
      attachResponseContext(mapped, response ? parseResponseContext(response.headers) : null);
      throw mapped;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Make a request that returns the full response (for non-standard responses).
   *
   * **⚠️ No resilience features.** Unlike {@link request}, this method bypasses:
   * - **Retry with backoff** — transient 502/503/504 errors are not retried
   * - **Token refresh on 401** — expired sessions are not automatically re-authenticated
   * - **Rate limit tracking** — `Retry-After` headers are not parsed or respected
   *
   * Use this only for endpoints that return non-standard response envelopes.
   * For standard API calls, prefer {@link request} which includes all resilience features.
   *
   * @throws {ClientRefusedError} Before sending, if `endpoint` holds a dot segment (`.` or `..`,
   *   percent-encoded or not), malformed percent-encoding, or a path the URL parser would change,
   *   or if `headers` sets `X-Forwarded-For` or `X-Ulu-Access-Token` (use the client's
   *   `forwardedFor` / `accessToken` options).
   */
  async requestRaw<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    endpoint: string,
    data?: object,
    options?: { params?: object; headers?: Record<string, string> }
  ): Promise<T> {
    const params = method === 'GET' ? data : options?.params;
    const body = method !== 'GET' ? JSON.stringify(data) : undefined;

    const response = await this.executeFetch(method, endpoint, {
      params: params as object,
      headers: options?.headers,
      body,
    });

    const text = await response.text();
    if (!text) {
      return undefined as T;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SdkApiError(response.status, 'Invalid JSON response');
    }

    return parsed as T;
  }

  /**
   * Make a request that returns binary data (ArrayBuffer).
   *
   * **⚠️ No resilience features.** Unlike {@link request}, this method bypasses:
   * - **Retry with backoff** — transient 502/503/504 errors are not retried
   * - **Token refresh on 401** — expired sessions are not automatically re-authenticated
   * - **Rate limit tracking** — `Retry-After` headers are not parsed or respected
   *
   * Use this only for binary downloads (e.g., avatar images).
   * For standard API calls, prefer {@link request} which includes all resilience features.
   *
   * @throws {ClientRefusedError} Before sending, if `endpoint` holds a dot segment (`.` or `..`,
   *   percent-encoded or not), malformed percent-encoding, or a path the URL parser would change,
   *   or if `headers` sets `X-Forwarded-For` or `X-Ulu-Access-Token` (use the client's
   *   `forwardedFor` / `accessToken` options).
   */
  async requestBinary(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    endpoint: string,
    options?: { params?: object; headers?: Record<string, string> }
  ): Promise<{ data: ArrayBuffer; contentType: string; headers: Headers }> {
    const response = await this.executeFetch(method, endpoint, {
      params: options?.params as object,
      headers: options?.headers,
      removeContentType: true,
    });

    const responseData = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
    return { data: responseData, contentType, headers: response.headers };
  }

  /**
   * Make a resilient request and return the raw `Response` with its body
   * UNREAD, for streaming consumers (exports, large downloads).
   *
   * Unlike {@link requestRaw}/{@link requestBinary}, this method runs the full
   * resilience loop **through headers**: transient-error retry with
   * backoff/Retry-After, deduplicated 401 token refresh, redirect rejection
   * (`RedirectError` + `redirect_rejected` event before any body or header is
   * consumed), rate-limit tracking, and security-event emission — everything
   * {@link request} does up to the moment a 2xx response arrives. Non-2xx
   * responses buffer the JSON error body and throw the same typed
   * {@link SdkApiError} hierarchy as `request()`.
   *
   * **Contract after handoff — the transport steps back at the first body byte:**
   * - **No retry after body handoff.** A retry is only ever issued while the
   *   attempt is still pending; once a 2xx `Response` is returned, the
   *   transport never retries. A stream that dies after 2xx headers is a
   *   200-then-die the transport cannot heal — integrity verification (row
   *   counts, checksums) is the consumer's job.
   * - **Timeout covers time-to-headers only.** The internal timer is released
   *   at handoff; a slow or infinite body is NOT bounded by the transport.
   * - **Body cancellation belongs to the caller** via `options.signal`, which
   *   participates in the fetch for its full lifecycle. Callers that pipe the
   *   body onward (e.g. a BFF passthrough) should abort it from an idle
   *   watchdog.
   *
   * @throws {ClientRefusedError} Before sending, if `endpoint` holds a dot segment (`.` or `..`,
   *   percent-encoded or not), malformed percent-encoding, or a path the URL parser would change,
   *   or if `headers` sets `X-Forwarded-For` or `X-Ulu-Access-Token` (use the client's
   *   `forwardedFor` / `accessToken` options).
   */
  async requestStream(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    endpoint: string,
    options?: RequestStreamOptions
  ): Promise<Response> {
    const maxAttempts = Math.max(1, options?.retries ?? this.retries);
    const canRetry = method === 'GET' || (options?.retryMutations === true);
    return this.runWithResilience(method, endpoint, canRetry, maxAttempts, async (refreshAttempted) => {
      const { response, releaseTimeout } = await this.doFetchCore(
        method,
        endpoint,
        // GET query parameters travel in the `data` slot (buildRequestUrl reads
        // `data` for GET and `params` otherwise); streaming requests carry no body.
        method === 'GET' ? options?.params : undefined,
        options,
        refreshAttempted
      );
      // Handoff: from here the body's lifetime is caller-governed.
      releaseTimeout();
      return response;
    });
  }

  /**
   * Send a GET request and return the raw `Response` for streaming consumption.
   * Convenience wrapper over {@link requestStream}.
   * @param endpoint - API endpoint path (e.g. '/export/projects/p1/issues')
   * @param params - Query parameters as key-value pairs
   * @param options - Additional stream options (headers, signal, retries)
   */
  async getStream(
    endpoint: string,
    params?: object,
    options?: Omit<RequestStreamOptions, 'params'>
  ): Promise<Response> {
    return this.requestStream('GET', endpoint, { ...options, params });
  }

  /**
   * Send a GET request. Automatically retried on transient errors.
   * @param endpoint - API endpoint path (e.g. '/items')
   * @param params - Query parameters as key-value pairs
   * @returns Response body of type T (unvalidated — parse with a Zod schema if needed)
   */
  async get<T>(endpoint: string, params?: object): Promise<T> {
    return this.request<T>('GET', endpoint, params);
  }

  /**
   * Send a POST request. Not retried by default (use `retryMutations` to opt in).
   * @param endpoint - API endpoint path
   * @param data - Request body
   * @param options - skipAuth to bypass auth, retryMutations to enable retry
   * @returns Response body of type T (unvalidated — parse with a Zod schema if needed)
   */
  async post<T>(endpoint: string, data?: object, options?: { skipAuth?: boolean; retryMutations?: boolean }): Promise<T> {
    return this.request<T>('POST', endpoint, data, options);
  }

  /**
   * Send a PATCH request. Not retried by default.
   * @param endpoint - API endpoint path
   * @param data - Request body with partial update fields
   * @param options - params for query parameters, skipAuth to bypass auth
   * @returns Response body of type T (unvalidated — parse with a Zod schema if needed)
   */
  async patch<T>(endpoint: string, data?: object, options?: { params?: object; skipAuth?: boolean }): Promise<T> {
    return this.request<T>('PATCH', endpoint, data, options);
  }

  /**
   * Send a PUT request. Not retried by default.
   * @param endpoint - API endpoint path
   * @param data - Request body
   * @param options - skipAuth to bypass auth
   * @returns Response body of type T (unvalidated — parse with a Zod schema if needed)
   */
  async put<T>(endpoint: string, data?: object, options?: { skipAuth?: boolean }): Promise<T> {
    return this.request<T>('PUT', endpoint, data, options);
  }

  /**
   * Send a DELETE request. Not retried by default.
   * @param endpoint - API endpoint path
   * @param data - Optional request body
   * @param options - skipAuth to bypass auth, retryMutations to enable retry
   * @returns Response body of type T (unvalidated — parse with a Zod schema if needed)
   */
  async delete<T>(endpoint: string, data?: object, options?: { skipAuth?: boolean; retryMutations?: boolean }): Promise<T> {
    return this.request<T>('DELETE', endpoint, data, options);
  }

  /**
   * Get the auth base URL (for creating temporary clients with same auth endpoint)
   */
  getAuthBaseUrl(): string {
    return this.authBaseUrl;
  }

  /**
   * Get the auth strategy (for session management)
   */
  getAuthStrategy(): AuthStrategy | null {
    return this.authStrategy;
  }

  /**
   * Replace the auth strategy (e.g., after login obtains a session token).
   *
   * This is an intentional trusted-caller capability: the login flow swaps in a
   * session token here. It performs no authorization check of its own — any code
   * holding the client reference can replace the credential the client
   * exercises. That is by design (the SDK's trust boundary is the process; see
   * SCOPE.md), but because a swap changes which credential every subsequent
   * request carries, it emits an `auth_strategy_replaced` security event so
   * embedders can observe and correlate credential changes.
   */
  setAuthStrategy(strategy: AuthStrategy | null): void {
    const previousType: AuthType = this.authStrategy?.getType() ?? 'none';
    const newType: AuthType = strategy?.getType() ?? 'none';
    this.authStrategy = strategy;
    this.emitSecurityEvent({
      type: 'auth_strategy_replaced',
      timestamp: new Date().toISOString(),
      message: `Auth strategy replaced (${previousType} -> ${newType}).`,
      previousType,
      newType,
    });
  }

  /**
   * Deliver a security event to the consumer handler, best-effort.
   *
   * Never throws into the caller: a handler that throws is caught and logged so
   * a faulty telemetry sink cannot break request flow. The handler is not
   * awaited — events are fire-and-forget.
   */
  private emitSecurityEvent(event: SecurityEvent): void {
    if (!this.onSecurityEvent) return;
    const ignore = (err: unknown): void => {
      // The isolation boundary must hold even if the consumer's own logger
      // throws — otherwise the warn below would re-raise (synchronously, or as an
      // unhandled rejection inside the async .catch) the very failure we are
      // absorbing. Swallow anything a failing logger emits.
      try {
        this.logger.warn(
          `onSecurityEvent handler failed and was ignored: ${err instanceof Error ? err.message : String(err)}`
        );
      } catch {
        /* nothing we can safely do if logging itself fails */
      }
    };
    try {
      // The handler is typed `(event) => void`, but TypeScript's void-assignability
      // rule lets consumers pass an `async` handler (Sentry/SIEM sinks usually are).
      // A synchronous try/catch cannot catch a rejection that happens after the
      // handler's first `await`; that would surface as an unhandled rejection and
      // crash the process on Node >= 15 — precisely during a security event, and
      // in violation of the documented isolation guarantee. So if the handler
      // returns a thenable, adopt it and route any rejection to a logged warning.
      // Still fire-and-forget: the SDK never awaits telemetry.
      const result: unknown = this.onSecurityEvent(event);
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(ignore);
      }
    } catch (err) {
      ignore(err);
    }
  }

  /**
   * Compose the internal timeout signal with a caller-supplied signal.
   *
   * Primary path is `AbortSignal.any` (weak-ref dependent tracking — settled
   * composites are reclaimable, the right semantics for signals that outlive
   * the timer release at streaming handoff). `AbortSignal.any` landed in Node
   * 20.3.0; the `engines` floor declares that, but engines is advisory unless
   * the consumer sets engine-strict — and the signal-passing path is exactly
   * the flagship BFF idle-watchdog path, so it must not be the one path that
   * crashes on Node 20.0–20.2. The fallback composes manually; its listeners
   * are only removed when a side aborts, which is acceptable for the legacy
   * path (per-request signals, bounded lifetime).
   */
  private static composeAbortSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([a, b]);
    }
    const composite = new AbortController();
    if (a.aborted) {
      composite.abort(a.reason);
    } else if (b.aborted) {
      composite.abort(b.reason);
    } else {
      a.addEventListener('abort', () => composite.abort(a.reason), { once: true });
      b.addEventListener('abort', () => composite.abort(b.reason), { once: true });
    }
    return composite.signal;
  }

  /**
   * HTTP status codes a redirect-following client would actually follow. Used
   * only by the fallback path below. Deliberately NOT the whole 300–399 range:
   * 300 (Multiple Choices, no automatic follow), 304 (Not Modified — a normal
   * conditional-GET response, extremely common with ETags/If-None-Match and
   * CDNs), and 305/306 (deprecated/unused) are in the 3xx band but are NOT
   * redirects. Treating them as redirects would turn every 304 into a spurious
   * RedirectError and a false "MITM" security event.
   */
  private static readonly REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

  /**
   * Reject an upstream redirect. With `redirect: 'manual'`, standards-compliant
   * fetch returns a 3xx as an `opaqueredirect` (masked to status 0, unreadable)
   * rather than following it. We detect that deterministically here — no
   * undici-internal error-string matching — emit a `redirect_rejected` event,
   * and throw {@link RedirectError} so the request is not retried and the
   * redirect target never sees the body.
   *
   * Two signals, because HTTP stacks differ: `type === 'opaqueredirect'` is what
   * real undici/browsers report under `manual` mode (the production path); the
   * status check is a fallback for any adapter or test double that surfaces the
   * raw redirect status instead of masking it — and it matches only true
   * redirect codes ({@link REDIRECT_STATUSES}), never 304 and friends.
   *
   * @param origin - the configured origin actually being contacted at this call
   *   site (baseUrl for API requests, authBaseUrl for the login/refresh POST),
   *   so the event and error name the host that really redirected.
   */
  private assertNotRedirect(response: Response, origin: string): void {
    const isRedirect =
      response.type === 'opaqueredirect' ||
      HttpClient.REDIRECT_STATUSES.has(response.status);
    if (isRedirect) {
      this.emitSecurityEvent({
        type: 'redirect_rejected',
        timestamp: new Date().toISOString(),
        message:
          `Upstream returned a redirect from ${origin}; blocked before replaying the request. ` +
          'A redirect from a configured API origin can indicate MITM, a moved endpoint, or a captive portal.',
        baseUrl: origin,
      });
      throw new RedirectError(origin);
    }
  }

  /**
   * Get the last rate limit info from a response
   */
  getRateLimitInfo(): RateLimitInfo | null {
    if (!this.lastRateLimitInfo) return null;
    return { ...this.lastRateLimitInfo };
  }

  /**
   * Fire onRateLimitApproaching when remaining/limit drops below threshold.
   * Resets the flag when remaining recovers above threshold.
   */
  private checkRateLimitThreshold(): void {
    if (!this.onRateLimitApproaching || !this.lastRateLimitInfo) return;
    const { remaining, limit } = this.lastRateLimitInfo;
    if (limit <= 0) return;

    const ratio = remaining / limit;
    if (ratio <= this.rateLimitThreshold) {
      if (!this.rateLimitWarningFired) {
        this.rateLimitWarningFired = true;
        this.onRateLimitApproaching({ ...this.lastRateLimitInfo });
      }
    } else {
      this.rateLimitWarningFired = false;
    }
  }

  /**
   * Create an HTTP error from response data
   */
  private createHttpError(
    status: number,
    data: unknown,
    headers: Headers
  ): SdkApiError {
    const apiError = extractErrorBody(data);
    const requestId = headers.get('x-request-id') ?? apiError?.requestId;
    const retryAfter = headers.get('retry-after');

    // Fast path: no details and no retry-after to process
    if (!apiError?.details && !retryAfter) {
      return createErrorFromStatus(
        status,
        apiError?.message ?? `HTTP ${status}`,
        apiError?.code,
        undefined,
        requestId
      );
    }

    // Copy details, stripping keys that could contain server internals
    const details: Record<string, unknown> = {};
    if (apiError?.details) {
      for (const [key, value] of Object.entries(apiError.details)) {
        if (!REDACTED_DETAIL_KEYS.has(key)) {
          details[key] = value;
        }
      }
    }

    if (retryAfter) {
      const parsedRetryAfter = parseInt(retryAfter, 10);
      if (!isNaN(parsedRetryAfter)) {
        details.retryAfter = parsedRetryAfter;
      }
    }

    return createErrorFromStatus(
      status,
      apiError?.message ?? `HTTP ${status}`,
      apiError?.code,
      Object.keys(details).length > 0 ? details : undefined,
      requestId
    );
  }

  /**
   * Handle fetch-specific errors (network, timeout, etc.)
   */
  private handleFetchError(error: unknown): Error {
    if (error instanceof SdkApiError) {
      return error;
    }

    if (error instanceof DOMException && error.name === 'AbortError') {
      return new TimeoutError(this.timeout);
    }

    if (error instanceof TypeError) {
      const hint = !this.authStrategy
        ? ' (No credentials configured — if this is not a public endpoint, set ULUOPS_API_KEY or pass apiKey to the constructor.)'
        : '';
      return new NetworkError(
        `${error.message}${hint}. Try: curl -I ${this.baseUrl ?? '<baseUrl>'}`,
        this.baseUrl
      );
    }

    if (error instanceof Error) {
      return error;
    }

    return new Error(String(error));
  }

  /**
   * Calculate backoff delay, preferring the server's retry-after header
   * when available. Falls back to exponential backoff with jitter.
   */
  private calculateBackoffWithRetryAfter(error: Error, attempt: number): number {
    // Prefer server-specified retry-after (in seconds) from 429/503 responses
    if (error instanceof RateLimitError || error instanceof ServiceUnavailableError) {
      const { retryAfter } = error;
      if (typeof retryAfter === 'number' && retryAfter > 0) {
        // Cap at MAX_BACKOFF_MS to prevent absurd waits
        return Math.min(retryAfter * 1000, MAX_BACKOFF_MS);
      }
    }
    return this.calculateBackoff(attempt);
  }

  /**
   * Calculate exponential backoff delay with jitter
   */
  private calculateBackoff(attempt: number): number {
    const delay = BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
    const jitterRange = JITTER_MAX - JITTER_MIN;
    const jitter = delay * (JITTER_MIN + Math.random() * jitterRange);
    return Math.min(delay + jitter, MAX_BACKOFF_MS);
  }

  /**
   * Validate that a base URL uses HTTPS for non-loopback targets.
   * Prevents SSRF via environment variable injection and cleartext credential transmission.
   *
   * Scope: validates the configured origin only, not per-request destinations.
   * This is sufficient because runtime URLs are constructed via buildUrl() which
   * concatenates this validated baseUrl with SDK-controlled endpoint path literals
   * (e.g., '/auth/login', '/definitions/:type/:name'). No consumer-supplied strings
   * reach URL construction, so destination-level SSRF is not possible through the SDK.
   *
   * HTTP is allowed only for loopback names ('localhost', '127.0.0.1', '[::1]')
   * and IP literals in RFC1918 ranges. Hostnames that visually resemble private
   * IPs ('10.attacker.example') do not qualify — only actual IPv4 literals
   * (verified via node:net isIP) are tested against the private ranges.
   * '0.0.0.0' is rejected because it is a bind address, not a valid destination.
   */
  private static validateBaseUrl(url: string): void {
    try {
      const parsed = new URL(url);
      // Reject URL-embedded credentials (https://user:pass@host). This SDK
      // authenticates via Authorization headers (apiKey / session / email+password),
      // never via URL user-info — and a credential smuggled into the URL would leak
      // through the otherwise-credential-safe error and event surfaces that name the
      // origin (RedirectError.message/details, redirect_rejected.baseUrl, and the
      // pre-existing NetworkError.message). Fail fast with a clear message rather
      // than silently stripping something the caller might be relying on.
      if (parsed.username || parsed.password) {
        throw new ClientRefusedError(
          'baseUrl must not contain embedded user credentials (user:password@host). ' +
          'Authenticate with the apiKey, sessionToken, or email/password options instead.'
        );
      }
      if (parsed.protocol === 'https:') return;
      const host = parsed.hostname;
      const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
      // Only treat as private when host is an actual IPv4 literal — DNS names whose
      // labels start with '10.' or '192.168.' must not bypass HTTPS enforcement.
      const isPrivateIp =
        isIP(host) === 4 &&
        (
          /^10\./.test(host) ||
          /^192\.168\./.test(host) ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(host)
        );
      if (!isLoopback && !isPrivateIp) {
        throw new ClientRefusedError(
          `baseUrl must use HTTPS for non-loopback targets (got ${parsed.protocol}//${parsed.hostname}). ` +
          `HTTP is only allowed for localhost/127.0.0.1/[::1] and IPv4 literals in RFC1918 ranges.`
        );
      }
    } catch (e) {
      if (e instanceof TypeError) {
        throw new ClientRefusedError(`Invalid baseUrl: ${url} (expected an absolute URL such as https://api.uluops.ai/api/v1)`);
      }
      throw e;
    }
  }

  /**
   * Validate header names and values against RFC 7230 to reject CR/LF/NUL
   * injection (request smuggling) and out-of-spec characters. Applied to
   * consumer-supplied `defaultHeaders` at construction. Per-request `headers`
   * are not checked here: fetch rejects malformed ones itself, and
   * `mergeRequestHeaders` refuses `X-Forwarded-For` among them.
   *
   * RFC 7230 §3.2.6 — header name is `1*tchar`; value is VCHAR/obs-text.
   * CR (0x0D), LF (0x0A), and NUL (0x00) are explicitly forbidden in both.
   */
  private static validateHeaders(headers: Record<string, string> | undefined): void {
    if (!headers) return;
    const tchar = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    const forbiddenValueChars = /[\r\n\0]/;
    for (const [name, value] of Object.entries(headers)) {
      if (typeof name !== 'string' || typeof value !== 'string') {
        throw new ClientRefusedError(`Invalid header: name and value must be strings`);
      }
      if (!tchar.test(name)) {
        throw new ClientRefusedError(
          `Invalid header name "${name}": must match RFC 7230 tchar (alphanumeric and !#$%&'*+-.^_\`|~)`
        );
      }
      if (forbiddenValueChars.test(value)) {
        throw new ClientRefusedError(
          `Invalid header value for "${name}": CR, LF, and NUL characters are forbidden (header smuggling prevention)`
        );
      }
    }
  }

  /**
   * The one place per-request headers meet `defaultHeaders`. Both fetch paths (`doFetchCore`
   * for request/requestStream, `executeFetch` for requestRaw/requestBinary) build their headers
   * here, so the `X-Forwarded-For` / `X-Ulu-Access-Token` refusal cannot be skipped by choosing a
   * method.
   */
  private mergeRequestHeaders(headers: Record<string, string> | undefined): Record<string, string> {
    HttpClient.refuseForwardedFor(headers);
    return { ...this.defaultHeaders, ...headers };
  }

  /**
   * Refuses any spelling of `X-Forwarded-For` or `X-Ulu-Access-Token`; only the `forwardedFor`
   * and `accessToken` config fields set them. (The name is kept from 0.24.0, when it guarded
   * `X-Forwarded-For` alone.)
   */
  private static refuseForwardedFor(headers: Record<string, string> | undefined): void {
    if (!headers) return;
    for (const name of Object.keys(headers)) {
      const lower = name.toLowerCase();
      if (lower === 'x-forwarded-for') {
        throw new ClientRefusedError(
          'X-Forwarded-For cannot be set as a header; use the client\'s forwardedFor option'
        );
      }
      if (lower === 'x-ulu-access-token') {
        throw new ClientRefusedError(
          'X-Ulu-Access-Token cannot be set as a header; use the client\'s accessToken option'
        );
      }
    }
  }

  /**
   * Sets `Authorization` from the strategy and, while that strategy is the service credential this
   * client was built with, `X-Ulu-Access-Token`. A `setAuthStrategy` swap to any other strategy
   * stops the token, so a user's access token never rides beside another bearer.
   */
  private applyAuthHeaders(headers: Record<string, string>): void {
    if (!this.authStrategy) return;
    headers['Authorization'] = this.authStrategy.getAuthorizationHeader();
    if (this.sendsAccessToken()) {
      headers['X-Ulu-Access-Token'] = this.accessToken as string;
    }
  }

  /** True while the live strategy is the service credential this client was built with. */
  private sendsAccessToken(): boolean {
    return this.accessToken !== null && this.authStrategy !== null && this.authStrategy === this.delegationStrategy;
  }

  /**
   * Names what a 401 rejected. With the access token sent, the API may have refused either the
   * service credential or the user's short-lived token (more often the token, on expiry), so the
   * message must not blame the service credential alone (review p1a1-r1).
   */
  private rejectedCredentialLabel(): string {
    if (this.sendsAccessToken()) return 'service credential or delegated access token';
    return `${this.authStrategy?.getType() ?? 'none'} credential`;
  }

  /** `uloa_` + at least `MIN_DELEGATED_CREDENTIAL_BODY_LENGTH` base64url characters. */
  private static validateAccessToken(token: string): void {
    const minLength = ACCESS_TOKEN_PREFIX.length + MIN_DELEGATED_CREDENTIAL_BODY_LENGTH;
    if (
      typeof token !== 'string' ||
      !token.startsWith(ACCESS_TOKEN_PREFIX) ||
      token.length < minLength ||
      !/^[A-Za-z0-9_-]+$/.test(token)
    ) {
      throw new ClientRefusedError(
        `Invalid accessToken: expected ${ACCESS_TOKEN_PREFIX} followed by at least ${MIN_DELEGATED_CREDENTIAL_BODY_LENGTH} base64url characters`,
        { field: 'accessToken' }
      );
    }
  }

  /**
   * Refuses an endpoint whose path holds a dot segment (`.` or `..`, percent-encoded or not) or
   * an encoded slash followed by one. `encodeURIComponent('..')` is `..`, so an id or name
   * argument of `..` would otherwise reach the URL parser, which normalizes it and moves the
   * request up a segment (mcp-uluops-ai R4-L13). Checked before any URL is built.
   */
  private static refuseDotSegments(endpoint: string): void {
    const path = endpoint.split(/[?#]/, 1)[0] ?? '';
    for (const raw of path.split('/')) {
      let seg: string;
      try {
        seg = decodeURIComponent(raw);
      } catch {
        // Fail closed: a segment that does not decode cannot be checked for an encoded `/..`,
        // and a lenient hop downstream may still decode its valid escapes (review run #6).
        throw new ClientRefusedError('Invalid path argument: malformed percent-encoding');
      }
      if (seg === '.' || seg === '..' || /(^|[/\\])\.\.?([/\\]|$)/.test(seg)) {
        throw new ClientRefusedError('Invalid path argument: dot segments (. or ..) are not allowed');
      }
    }
  }

  /**
   * Normalize a base URL and endpoint into a full URL
   */
  private static joinUrl(base: string, endpoint: string): string {
    HttpClient.refuseDotSegments(endpoint);
    const normalizedBase = base.replace(/\/$/, '');
    const normalizedPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const joined = `${normalizedBase}${normalizedPath}`;
    HttpClient.refuseResolvedPathChange(normalizedBase, normalizedPath, joined);
    return joined;
  }

  /**
   * The URL parser removes tab and newline anywhere and C0/space at the ends BEFORE it resolves
   * dot segments, so `/defs/.\t.` or `/defs/.. ` passes `refuseDotSegments` and still lands a
   * segment up (review run #6, SEM-COM/M). Rather than re-implement the parser, parse and compare:
   * the resolved path must keep every `/` the base and endpoint contributed. Dot resolution
   * removes at least one; a raw `\` (which the parser turns into `/`) adds one. Either refuses.
   */
  private static refuseResolvedPathChange(base: string, path: string, joined: string): void {
    const slashes = (p: string) => (p.match(/\//g) ?? []).length;
    const endpointPath = path.split(/[?#]/, 1)[0] ?? '';
    const expected = slashes(new URL(base).pathname.replace(/\/$/, '')) + slashes(endpointPath);
    if (slashes(new URL(joined).pathname) !== expected) {
      throw new ClientRefusedError('Invalid path argument: the path does not survive URL parsing unchanged');
    }
  }

  /**
   * Build full URL by concatenating baseUrl and endpoint
   */
  private buildUrl(endpoint: string): string {
    return HttpClient.joinUrl(this.baseUrl, endpoint);
  }

  /**
   * Build full URL using authBaseUrl (for login/refresh)
   */
  private buildAuthUrl(endpoint: string): string {
    return HttpClient.joinUrl(this.authBaseUrl, endpoint);
  }
}
