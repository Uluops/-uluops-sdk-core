/**
 * Shared constants for UluOps SDKs
 *
 * SDK-specific values (DEFAULT_BASE_URL, ENV_VARS, USER_AGENT, SDK_VERSION)
 * are NOT included here — each SDK defines those in its own constants file.
 */

// Re-export version from build-generated file (no manual sync needed)
export { SDK_CORE_VERSION } from './generated-version.js';

/**
 * Default request timeout in milliseconds
 */
export const DEFAULT_TIMEOUT = 30000;

/**
 * Largest timeout `HttpClient` accepts, in milliseconds (2^31-1, about 24.8 days). Node's
 * `setTimeout` turns any longer delay into 1 ms, which would abort every request at once.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Default retry count for transient errors
 */
export const DEFAULT_RETRY_COUNT = 3;

/**
 * Base delay for exponential backoff (in ms)
 */
export const BACKOFF_BASE_MS = 1000;

/**
 * Maximum backoff delay (in ms)
 */
export const MAX_BACKOFF_MS = 30000;

/**
 * Jitter range for backoff calculation (10-20% of delay)
 */
export const JITTER_MIN = 0.1;
export const JITTER_MAX = 0.2;

/**
 * API key prefix
 */
export const API_KEY_PREFIX = 'ulr_';

/**
 * Minimum API key length (prefix + at least 16 chars). Shared by the
 * `ApiKeyAuth` constructor and the `isApiKey` pre-flight check so a key that
 * passes `isApiKey` will also pass the constructor.
 */
export const MIN_API_KEY_LENGTH = 20;

/**
 * Prefix of the remote MCP host's service credential (mcp-uluops-ai R1, spec §6.2). Accepted
 * only by `ServiceCredentialAuth`, selected by the explicit `serviceCredential` field; `ApiKeyAuth`
 * refuses it.
 */
export const SERVICE_CREDENTIAL_PREFIX = 'ulsvc_';

/**
 * Prefix of a delegated user's OAuth access token, sent as `X-Ulu-Access-Token` beside the
 * service credential (mcp-uluops-ai R1).
 */
export const ACCESS_TOKEN_PREFIX = 'uloa_';

/**
 * Shortest body (after the prefix) accepted for `ulsvc_` and `uloa_` values. 16 is the width
 * `sanitizeString` redacts bare values at, so any value the SDK accepts is one `sanitizeString`
 * redacts. The object sanitizers (`sanitizeForLog`, `sanitizeForDisplay`) redact by key name
 * instead; `serviceCredential`, `accessToken` and `X-Ulu-Access-Token` are among those keys.
 */
export const MIN_DELEGATED_CREDENTIAL_BODY_LENGTH = 16;

/**
 * Config file paths
 */
export const CONFIG_PATHS = {
  LOCAL_ENV: '.env',
  GLOBAL_DIR: '.uluops',
  GLOBAL_ENV: '.uluops/.env',
  CREDENTIALS: '.uluops/credentials.json',
} as const;

/**
 * HTTP status codes (superset of both SDKs)
 */
export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_ENTITY: 422,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
} as const;

/**
 * Retryable HTTP status codes
 */
export const RETRYABLE_STATUS_CODES = new Set([
  HTTP_STATUS.BAD_GATEWAY,
  HTTP_STATUS.SERVICE_UNAVAILABLE,
  HTTP_STATUS.GATEWAY_TIMEOUT,
  HTTP_STATUS.TOO_MANY_REQUESTS,
]);

/**
 * Error codes (superset of both SDKs)
 */
export const ERROR_CODES = {
  BAD_REQUEST: 'BAD_REQUEST',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  CLIENT_REFUSED: 'CLIENT_REFUSED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNPROCESSABLE_ENTITY: 'UNPROCESSABLE_ENTITY',
  RATE_LIMITED: 'RATE_LIMITED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  REDIRECT_ERROR: 'REDIRECT_ERROR',
  TIMEOUT: 'TIMEOUT',
  UNKNOWN: 'UNKNOWN',
} as const;
