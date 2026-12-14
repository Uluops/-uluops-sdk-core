// HTTP
export { HttpClient, type HttpClientConfig, type RequestStreamOptions, type RequestOptions } from './http/http-client.js';
export {
  ApiKeyAuth,
  ServiceCredentialAuth,
  JwtSessionAuth,
  createAuthStrategy,
  type AuthStrategy,
  type AuthConfig,
} from './http/auth-strategy.js';
export type { FetchClient } from './http/fetch-adapter.js';
export type {
  SecurityEvent,
  SecurityEventType,
  SecurityEventHandler,
  SecurityEventBase,
  AuthType,
  ConcreteAuthType,
  AuthFailureEvent,
  RedirectRejectedEvent,
  TokenRefreshFailedEvent,
  AuthStrategyReplacedEvent,
} from './http/security-events.js';

// Errors
export {
  SdkApiError,
  ValidationError,
  ClientRefusedError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  PayloadTooLargeError,
  UnprocessableError,
  RateLimitError,
  ServiceUnavailableError,
  NetworkError,
  RedirectError,
  TimeoutError,
  createErrorFromStatus,
  isSdkApiError,
  isValidationError,
  isClientRefusedError,
  isUnauthorizedError,
  isForbiddenError,
  isNotFoundError,
  isConflictError,
  isPayloadTooLargeError,
  isUnprocessableError,
  isRateLimitError,
  isServiceUnavailableError,
  isNetworkError,
  isRedirectError,
  isTimeoutError,
} from './errors/errors.js';

// Config
export {
  loadCredentials,
  loadConfig,
  loadEnvFiles,
  loadStoredCredentials,
  getGlobalConfigDir,
  getCredentialsPath,
  isApiKey,
  validateCredentials,
  type Credentials,
  type SdkConfig,
  type EnvVarConfig,
} from './config/loaders.js';

export {
  SDK_CORE_VERSION,
  DEFAULT_TIMEOUT,
  MAX_TIMEOUT_MS,
  DEFAULT_RETRY_COUNT,
  BACKOFF_BASE_MS,
  MAX_BACKOFF_MS,
  JITTER_MIN,
  JITTER_MAX,
  API_KEY_PREFIX,
  MIN_API_KEY_LENGTH,
  SERVICE_CREDENTIAL_PREFIX,
  ACCESS_TOKEN_PREFIX,
  MIN_DELEGATED_CREDENTIAL_BODY_LENGTH,
  CONFIG_PATHS,
  HTTP_STATUS,
  ERROR_CODES,
  RETRYABLE_STATUS_CODES,
} from './config/constants.js';

// Utils
export {
  sleep,
  retry,
  isPlainObject,
  isUuid,
  truncate,
  parseRateLimitHeaders,
  toQuery,
  type RateLimitInfo,
  type QueryParams,
  type QueryParamValue,
} from './utils/helpers.js';

export {
  createLogger,
  type Logger,
} from './utils/logger.js';

export {
  redactSensitive,
  sanitizeForDisplay,
  sanitizeForLog,
  sanitizeString,
} from './utils/sanitize.js';

export {
  computeHash,
  computePromptHash,
  verifyHash,
  verifyPromptHash,
} from './utils/hash.js';

export { parseResponseContext, attachResponseContext, type ResponseContext, type WithResponseContext } from './http/response-context.js';
