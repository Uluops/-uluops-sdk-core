**[UluOps](https://uluops.ai)** · The operations layer for agentic work

UluOps turns agent runs into tracked findings — scored, fingerprinted, and carried forward until they're resolved.

---

# @uluops/sdk-core

[![npm version](https://img.shields.io/npm/v/@uluops/sdk-core.svg)](https://www.npmjs.com/package/@uluops/sdk-core)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-20.3+-green.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)

Shared infrastructure for UluOps SDKs: HTTP client, authentication strategies, error hierarchy, configuration loaders, utility functions, the decision-classification register, and the artifact-declaration builders that every tracker writer uses (`@uluops/sdk-core/artifacts`, Node only). It is used by [`@uluops/ops-sdk`](https://www.npmjs.com/package/@uluops/ops-sdk), [`@uluops/registry-sdk`](https://www.npmjs.com/package/@uluops/registry-sdk) and `@uluops/core`, and is designed to be extended by an SDK rather than used directly by end users.

## Quick Start

### Building an SDK on top of sdk-core

```typescript
import { HttpClient, type HttpClientConfig } from '@uluops/sdk-core/http';

// Extend HttpClient with your SDK's defaults
class MyHttpClient extends HttpClient {
  constructor(config: Partial<HttpClientConfig> = {}) {
    super({
      baseUrl: config.baseUrl ?? 'https://api.example.com/v1',
      sdkName: '@my-org/my-sdk',
      sdkVersion: '1.0.0',
      loggerPrefix: '[my-sdk:http]',
      ...config,
    });
  }
}

const http = new MyHttpClient({ apiKey: 'ulr_your-api-key-here' });

// Type-safe API calls with automatic retry, auth, and error mapping
const data = await http.get<{ items: string[] }>('/items');
const created = await http.post<{ id: string }>('/items', { name: 'new item' });
```

> See [Error handling with typed errors](#error-handling-with-typed-errors) below for `try/catch` patterns.

### Using the HTTP client directly

```typescript
import { HttpClient } from '@uluops/sdk-core';

const client = new HttpClient({
  baseUrl: 'https://api.example.com/v1',
  sdkName: 'my-app',
  sdkVersion: '1.0.0',
  loggerPrefix: '[my-app]',
  apiKey: 'ulr_your-api-key-here',
  timeout: 30000,
  retries: 3,
  // Optional: route security-relevant events (rejected credentials, blocked
  // redirects, failed token refresh, credential swaps) to your telemetry sink.
  // See "Security Events" below.
  onSecurityEvent: (event) => myTelemetry.record(event),
});

const result = await client.get<MyType>('/endpoint');
```

### Error handling with typed errors

```typescript
import { NotFoundError, RateLimitError, isSdkApiError } from '@uluops/sdk-core/errors';

// `client` is the HttpClient from the snippet above.
try {
  await client.get('/missing-resource');
} catch (error) {
  if (error instanceof NotFoundError) {
    console.log('Not found:', error.message);
  } else if (error instanceof RateLimitError) {
    console.log(`Rate limited. Retry after ${error.retryAfter}s`);
  } else if (isSdkApiError(error)) {
    console.log(`API error [${error.code}]: ${error.message}`);
  }
}
```

## Table of Contents

- [Overview](#overview)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [API Reference](#api-reference)
  - [HttpClient](#httpclient)
  - [Security Events](#security-events)
  - [Authentication](#authentication)
  - [Errors](#errors)
  - [Configuration](#configuration)
  - [Utilities](#utilities)
  - [Decision Classification](#decision-classification)
  - [Artifact Declarations](#artifact-declarations)
- [Package Exports](#package-exports)
- [Extending for Your SDK](#extending-for-your-sdk)
- [Per-response organization context (v0.18.0+)](#per-response-organization-context-v0180)
- [License](#license)

## Overview

It provides:

- **HTTP Client**: Native `fetch`-based client with timeout, retry, auth, rate limiting, `{ data: T }` envelope parsing, and a structured [security-event channel](#security-events)
- **Authentication**: API key and JWT session strategies with automatic token refresh
- **Error Hierarchy**: 11 typed error classes mapped to HTTP status codes, plus type guard functions
- **Configuration**: Credential chain loader (constructor > env vars > .env files > stored credentials)
- **Utilities**: Logger with sensitive data redaction (object-level and string-level), retry with exponential backoff, rate limit header parsing
- **Artifact declarations** (`@uluops/sdk-core/artifacts`, Node only, v0.21.0+): the canonical `repo`, repo-relative `path`, spawn `hash` and `revisionOf` every tracker writer sends with a run. [Details](#artifact-declarations)
- **Decision classification** (`@uluops/sdk-core/decisions`): the shared register that maps an agent's decision string to a category (`positive`, `negative`, `conditional`, `invalid`, `neutral`). [Details](#decision-classification)

## Prerequisites

- Node.js 20.3.0 or higher (uses native `fetch`; streaming uses `AbortSignal.any`, added in 20.3.0)
- TypeScript 5.0+ (for TypeScript users)
- ESM project (`"type": "module"` in package.json) — this package is ESM-only

## Installation

```bash
# npm
npm install @uluops/sdk-core

# yarn
yarn add @uluops/sdk-core

# pnpm
pnpm add @uluops/sdk-core
```

## API Reference

### HttpClient

The core HTTP client using native `fetch` with automatic retry, auth, and error mapping.

#### Configuration

```typescript
import { HttpClient, type HttpClientConfig } from '@uluops/sdk-core/http';

const client = new HttpClient({
  // Required
  baseUrl: 'https://api.example.com/v1',   // API base URL
  sdkName: '@my-org/my-sdk',               // For User-Agent header
  sdkVersion: '1.0.0',                     // For User-Agent header
  loggerPrefix: '[my-sdk:http]',           // Log message prefix

  // Authentication (choose one)
  apiKey: 'ulr_...',                        // API key (preferred)
  sessionToken: 'jwt-token',               // Existing session token
  email: 'user@example.com',               // Email for login
  password: 'password',                    // Password for login

  // Optional
  authBaseUrl: 'https://auth.example.com', // Separate auth endpoint URL
  timeout: 30000,                          // Request timeout in ms (default: 30000)
  retries: 3,                              // Max retry attempts (default: 3)
  debug: false,                            // Enable debug logging
  defaultHeaders: { 'X-Custom': 'value' }, // Extra default headers
  onTokenRefresh: (token) => { /* ... */ },// Token refresh callback
  onRateLimitApproaching: (info) => {      // Fires when remaining < threshold
    console.warn(`${info.remaining}/${info.limit} remaining`);
  },
  rateLimitThreshold: 0.1,                 // Threshold ratio (default: 0.1)
  onRetry: ({ attempt, maxAttempts, error, delayMs }) => {
    console.warn(`Retry ${attempt}/${maxAttempts} in ${delayMs}ms`);
  },
  onSecurityEvent: (event) => {             // Structured security telemetry
    myTelemetry.record(event);              // See "Security Events" below
  },
});
```

#### Request Methods

```typescript
// GET — always retried on transient errors
const data = await client.get<MyType>('/endpoint', { page: 1 });

// POST
const created = await client.post<MyType>('/endpoint', { name: 'value' });

// PUT
const updated = await client.put<MyType>('/endpoint/123', { name: 'updated' });

// PATCH (supports options: params, skipAuth)
const patched = await client.patch<MyType>('/endpoint/123', { name: 'patched' }, { skipAuth: true });

// DELETE
await client.delete('/endpoint/123');
```

#### Advanced Request Options

```typescript
// Retry mutations (POST/PUT/DELETE are NOT retried by default)
const result = await client.request<MyType>('POST', '/idempotent-endpoint', {
  body: { key: 'value' },
  retryMutations: true,
});

// The generic T is asserted at the JSON boundary, not validated at runtime.
// Parse the result yourself (the client takes no schema option; CHANGELOG 0.11.0 says why).
import { z } from 'zod';
const schema = z.object({ id: z.string(), name: z.string() });
const validated = schema.parse(await client.get<unknown>('/endpoint'));

// ⚠️ Raw response — bypasses retry, token refresh, and rate limit tracking
const raw = await client.requestRaw<MyRawType>('GET', '/endpoint');
console.log(raw); // parsed JSON without envelope unwrapping

// ⚠️ Binary response — same bypass as requestRaw
const binary = await client.requestBinary('GET', '/files/report.pdf');
console.log(binary.data, binary.contentType);
```

#### Streaming Responses (0.15.0+)

Unlike `requestRaw`/`requestBinary`, `requestStream`/`getStream` keep **full
resilience through headers** — transient-error retry with backoff/Retry-After,
deduplicated 401 token refresh, redirect rejection, rate-limit tracking, and
security-event emission — then hand off the redirect-checked, 2xx-guaranteed
`Response` with its body **unread**. Non-2xx responses buffer the JSON error
body and throw the same typed `SdkApiError` hierarchy as `request()`.

After handoff the transport steps back:

- **No retry ever.** A stream that dies after 2xx headers is a 200-then-die the
  transport cannot heal — integrity verification (row counts, checksums) is the
  consumer's job.
- **Timeout covers time-to-headers only.** The internal timer is released at
  handoff; a slow or infinite body is not bounded by the transport.
- **Body cancellation belongs to the caller** via `options.signal`, which
  participates in the fetch for its full lifecycle — thread an `AbortSignal`
  and abort it from an idle watchdog if the stream stalls.

```typescript
// Stream a dataset export (NDJSON) through a BFF passthrough
const watchdog = new AbortController();
const res = await client.getStream(
  '/export/projects/p1/issues',
  { format: 'ndjson' },
  { signal: watchdog.signal }
);
console.log(res.headers.get('x-export-total-rows')); // headers readable at handoff
return new Response(res.body, { headers: filtered(res.headers) }); // caller owns the body
```

#### Rate Limit Info

```typescript
// After any request, check rate limit headers
const info = client.getRateLimitInfo();
if (info) {
  console.log(`${info.remaining}/${info.limit} requests remaining`);
  console.log(`Resets at: ${info.reset}`);
}
```

#### Automatic Retries

The client automatically retries on transient errors (502, 503, 504, 429) and network failures (DNS, connection reset, ECONNREFUSED) with exponential backoff and jitter:

- **`retries` counts attempts, not re-tries**: it is the total number of attempts, with a floor of one. `retries: 3` (the default) is one try plus up to two retries; `retries: 0` and `retries: 1` both make exactly one attempt and surface the real typed error (e.g. `NetworkError`). Neither skips the request
- **GET vs mutations**: a GET is retried on transient and network errors, up to `retries` attempts; a mutation (POST/PUT/DELETE) only with `retryMutations: true`. `isRetryable()` on a `NetworkError` is always `true`; whether the client retries also depends on the method
- **Backoff**: Exponential with jitter (base: 1s, max: 30s)
- **401 handling**: Automatic token refresh with deduplication (one refresh at a time). A 401 with no configured credentials throws a `UnauthorizedError` explaining how to set them; a 401 with credentials present preserves the server's reason and appends guidance that the credential may be expired, revoked, or invalid
- **Redirects are NOT retried**: an upstream 3xx from the configured origin throws a non-retryable `RedirectError` (see [Security Events](#security-events)) — it is rejected before the request body is replayed, not treated as a transient fault
- **Server opt-out (v0.19.0+)**: a response whose error `details.retryable` is literally `false` is never retried, whatever its status — e.g. the tracker's 503 `busy` / `query_timeout`. The reason survives on `error.details.reason`
- **Visibility**: Use `onRetry` callback to observe retry attempts in real time

---

### Security Events

Beyond the operational `onRetry` / `onRateLimitApproaching` callbacks, the client exposes a single **structured security-event channel**. It delivers the security-relevant events the client already observes as a discriminated union, so you can route them to your telemetry sink instead of scraping free-text logs or classifying thrown errors.

```typescript
import { HttpClient, type SecurityEvent } from '@uluops/sdk-core';

const client = new HttpClient({
  baseUrl: 'https://api.example.com/v1',
  sdkName: 'my-app',
  sdkVersion: '1.0.0',
  loggerPrefix: '[my-app]',
  apiKey: 'ulr_your-api-key-here',
  onSecurityEvent: (event: SecurityEvent) => {
    switch (event.type) {
      case 'auth_failure':           // a sent credential was rejected (401)
        siem.alert('auth_rejected', { authType: event.authType, requestId: event.requestId });
        break;
      case 'redirect_rejected':      // upstream 3xx blocked before the body was replayed
        siem.alert('redirect_blocked', { origin: event.baseUrl });
        break;
      case 'token_refresh_failed':   // session re-login was rejected
        siem.alert('session_refresh_failed', {});
        break;
      case 'auth_strategy_replaced': // live credential swap via setAuthStrategy
        siem.alert('credential_swapped', { from: event.previousType, to: event.newType });
        break;
    }
  },
});
```

| Event `type` | Fires when | Payload fields (beyond `type`, `timestamp`, `message`) |
|--------------|-----------|--------------------------------------------------------|
| `auth_failure` | A sent credential is rejected with 401 | `authType`, `statusCode`, `requestId?` |
| `redirect_rejected` | The configured origin returns a 3xx the SDK refuses to follow | `baseUrl` |
| `token_refresh_failed` | A session token refresh (re-login) is rejected | `authType` (`'session'`) |
| `auth_strategy_replaced` | The live credential is swapped via `setAuthStrategy` | `previousType`, `newType` |

The channel is **reporting, not enforcement** — the SDK sets no policy and takes no action; you decide what constitutes an incident. Delivery is best-effort and fire-and-forget: a handler that throws is caught and logged, never propagated into request flow. Every event field is credential-safe by construction, so events may be logged verbatim. All event types (`SecurityEvent`, `SecurityEventHandler`, the four event interfaces, `AuthType`) are exported from the root and `/http`.

---

### Authentication

Three authentication strategies, resolved via priority chain.

#### API Key (Recommended)

Keys must start with `ulr_`, be at least 20 characters, and contain only alphanumeric characters, underscores, and hyphens.

```typescript
import { ApiKeyAuth } from '@uluops/sdk-core/http';

const auth = new ApiKeyAuth('ulr_your-api-key-here');
auth.getAuthorizationHeader(); // 'Bearer ulr_your-api-key-here'
auth.getType();                // 'api_key'
auth.isAuthenticated();        // true
```

#### JWT Session

```typescript
import { JwtSessionAuth } from '@uluops/sdk-core/http';
import type { FetchClient } from '@uluops/sdk-core/http';

const auth = new JwtSessionAuth({
  email: 'user@example.com',
  password: 'password',
  httpClient: myFetchClient,          // For login/refresh requests
  onTokenRefresh: (token) => { /* save token */ },
  // clearCredentialsAfterLogin: true (default) — zeroes password after first
  // login for CWE-316 mitigation, but disables automatic token refresh.
  // Set to false for long-lived sessions (MCP servers, daemons).
});

// Login happens automatically on first request
await auth.refresh();
auth.getSessionToken();  // 'jwt-token-here'
auth.getExpiresAt();     // Date
```

#### Strategy Factory

```typescript
import { createAuthStrategy } from '@uluops/sdk-core/http';

// Priority: apiKey > sessionToken > email/password
const strategy = createAuthStrategy({
  apiKey: 'ulr_...',
});
strategy.getType(); // 'api_key'
```

---

### Errors

All API errors extend `SdkApiError` and include `statusCode`, `code`, `message`, `details`, and `requestId`.
For HTTP 400, 422 and 429, the typed subclasses retain the server's cause `code` and structured `details`; for 502, 503 and 504, `ServiceUnavailableError` retains `details` (its `code` is always `SERVICE_UNAVAILABLE`). `isRetryable()` returns false when `details.retryable === false`. The request ID comes from `x-request-id`, or from the error body when the header is absent. A caller should use the cause and application-state details before choosing a recovery action; an uncertain write requires a state read before retry.

#### Error Classes

| Error | Status | When It Happens |
|-------|--------|-----------------|
| `ValidationError` | 400 | Invalid request data |
| `UnauthorizedError` | 401 | Missing or invalid credentials |
| `ForbiddenError` | 403 | Valid credentials but insufficient permissions |
| `NotFoundError` | 404 | Resource doesn't exist |
| `ConflictError` | 409 | Name collision or state conflict |
| `PayloadTooLargeError` | 413 | Request body exceeds size limit |
| `UnprocessableError` | 422 | Valid syntax but invalid semantics |
| `RateLimitError` | 429 | Too many requests (`retryAfter` property) |
| `ServiceUnavailableError` | 502, 503, 504 | Server temporarily down (`retryAfter` property; server `details` kept) |
| `NetworkError` | 0 | DNS failure, connection refused (retryable: retried for GETs, and for mutations with `retryMutations`) |
| `RedirectError` | 0 | Configured origin returned a 3xx the SDK refuses to follow (**not** retried) |
| `TimeoutError` | -1 | Request exceeded timeout. `statusCode` is a sentinel, not an HTTP status: test with `instanceof TimeoutError` or `code`, not `statusCode === 0` |

#### Error Factory

```typescript
import { createErrorFromStatus, NotFoundError } from '@uluops/sdk-core/errors';

// Signature: createErrorFromStatus(statusCode, message, code?, details?, requestId?)
const error = createErrorFromStatus(404, 'Project not found', 'NOT_FOUND', { id: '123' });
error instanceof NotFoundError; // true
error.isRetryable();            // false
```

#### Type Guards

```typescript
import {
  isSdkApiError,
  isValidationError,
  isNotFoundError,
  isConflictError,
  isUnprocessableError,
  isRateLimitError,
  isNetworkError,
  isRedirectError,
} from '@uluops/sdk-core/errors';

if (isSdkApiError(error)) {
  console.log(error.code, error.statusCode);
}
```

#### Error Serialization

Errors safely serialize to JSON with sensitive details redacted:

```typescript
const error = new NotFoundError('Item not found', { id: '123', apiKey: 'ulr_secret' });
console.log(JSON.stringify(error));
// { "name": "SdkApiError", "code": "NOT_FOUND", "statusCode": 404,
//   "message": "Item not found", "details": { "id": "123", "apiKey": "[REDACTED]" } }
// Note: keys matching sensitive patterns (apiKey, token, secret, jwt, passwd, etc.) are automatically redacted
```

---

### Configuration

#### Credential Loading

Loads credentials from multiple sources in priority order:

1. **Explicit arguments**: `apiKey`, `sessionToken`, `email`/`password`
2. **Environment variables**: via SDK-specific `EnvVarConfig`
3. **Local `.env` file**: via `dotenv` in the current working directory
4. **Global credentials**: `~/.uluops/credentials.json`

```typescript
import {
  loadCredentials,
  loadConfig,
  type EnvVarConfig,
  type Credentials,
  type SdkConfig,
} from '@uluops/sdk-core/config';

// Each SDK passes its own env var names
const MY_ENV_VARS: EnvVarConfig = {
  apiKey: 'MY_API_KEY',
  email: 'MY_EMAIL',
  password: 'MY_PASSWORD',
  baseUrl: 'MY_BASE_URL',
  debug: 'MY_DEBUG',
};

// Load credentials with priority chain
const creds: Credentials = loadCredentials({ envVars: MY_ENV_VARS });

// Load full config (credentials + baseUrl + debug)
const config: SdkConfig = loadConfig({
  envVars: MY_ENV_VARS,
  defaults: { baseUrl: 'https://api.example.com/v1' },
});
```

#### Credential Validation

```typescript
import { validateCredentials, isApiKey, API_KEY_PREFIX } from '@uluops/sdk-core/config';

// Throws ValidationError if no credentials found
validateCredentials({ apiKey: process.env.MY_API_KEY });

// Check API key format. Enforces the ulr_ prefix AND the minimum length
// (MIN_API_KEY_LENGTH, 20 chars) so a value that passes isApiKey also passes
// the ApiKeyAuth constructor.
isApiKey('ulr_abc123def456ghij'); // true  (20 chars)
isApiKey('invalid');              // false (no prefix)
isApiKey('ulr_short');            // false (prefix but too short)
```

#### Stored Credentials

```typescript
import { loadStoredCredentials, getCredentialsPath } from '@uluops/sdk-core/config';

// Path: ~/.uluops/credentials.json
console.log(getCredentialsPath());

// Load from stored file (returns null if not found or invalid)
// Warns if file permissions are world-readable on Unix systems
// Validates field formats (apiKey prefix, non-empty sessionToken/email)
const stored = loadStoredCredentials();
```

#### Environment & Paths

```typescript
import { loadEnvFiles, getGlobalConfigDir } from '@uluops/sdk-core/config';

// Load .env from cwd and ~/.uluops/.env
loadEnvFiles();

// Get the global config directory path (~/.uluops)
const configDir = getGlobalConfigDir();
```

#### Constants

```typescript
import {
  SDK_CORE_VERSION,      // package version string
  DEFAULT_TIMEOUT,       // 30000 ms
  DEFAULT_RETRY_COUNT,   // 3
  BACKOFF_BASE_MS,       // 1000 ms
  MAX_BACKOFF_MS,        // 30000 ms
  JITTER_MIN,            // 0.1 (10% of delay)
  JITTER_MAX,            // 0.2 (20% of delay)
  API_KEY_PREFIX,        // 'ulr_'
  HTTP_STATUS,           // { OK: 200, CREATED: 201, ... }
  ERROR_CODES,           // { NOT_FOUND: 'NOT_FOUND', ... }
  RETRYABLE_STATUS_CODES,// Set(502, 503, 504, 429)
  CONFIG_PATHS,          // { configDir, envFile, credentialsFile }
} from '@uluops/sdk-core/config';
```

---

### Utilities

#### Logger

```typescript
import { createLogger, type Logger } from '@uluops/sdk-core/utils';

const logger: Logger = createLogger('[my-sdk]', true);
logger.debug('Fetching', '/api/items');
logger.warn('Retry attempt', 2);
logger.error('Request failed', error);

// Disabled logger (no-ops)
const silent = createLogger('[my-sdk]', false);
```

#### Sensitive Data Redaction

```typescript
import { redactSensitive, sanitizeForLog, sanitizeForDisplay, sanitizeString } from '@uluops/sdk-core/utils';

// Redact showing last 4 chars
redactSensitive('ulr_secret_key_12345678', 4); // '***5678'

// Sanitize an object for logging (redacts sensitive keys in structured data)
sanitizeForLog({ apiKey: 'ulr_...', name: 'safe' });
// { apiKey: '[REDACTED]', name: 'safe' }

// Sanitize an object for display (deep, strips sensitive keys)
sanitizeForDisplay({ apiKey: 'ulr_...', name: 'safe' });
// { apiKey: '[REDACTED]', name: 'safe' }

// Sanitize a string (redacts credential values in free-form text)
sanitizeString('Login failed with apiKey=ulr_abc123def456');
// 'Login failed with [REDACTED]'
```

#### Retry with Backoff

```typescript
import { retry, sleep } from '@uluops/sdk-core/utils';

// Retry an async operation with exponential backoff
const result = await retry(
  () => fetchData(),
  { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000 },
);

// Simple delay
await sleep(1000);
```

#### Helpers

```typescript
import { isPlainObject, isUuid, truncate, toQuery } from '@uluops/sdk-core/utils';

isPlainObject({});           // true
isPlainObject([]);           // false
isUuid('550e8400-...');      // true
truncate('long string', 5); // 'long ...'

// Build query params from an object (accepts string, number, boolean, null)
const params = toQuery({ page: 1, active: true, empty: undefined });
// { page: 1, active: true } — undefined values stripped
```

#### Rate Limit Parsing

```typescript
import { parseRateLimitHeaders, type RateLimitInfo } from '@uluops/sdk-core/utils';

const headers = new Headers({
  'x-ratelimit-limit': '100',
  'x-ratelimit-remaining': '42',
  'x-ratelimit-reset': '1700000000',
});

const info: RateLimitInfo | undefined = parseRateLimitHeaders(headers);
// { limit: 100, remaining: 42, reset: Date }
```

#### Content Hashing

The canonical content-addressing implementation shared by the registry API (which
computes and stores hashes at publish time) and `@uluops/core` (which verifies
caller-pinned hashes at resolve time). Both sides import from here so they hash
**identically by construction**.

Two artifacts are hashed with two different rules and are **not** interchangeable:

- **YAML source** → `computeHash` — normalizes first (`yaml.parse` → `yaml.stringify`
  with sorted keys), so semantically identical documents hash identically.
  Falls back to raw bytes for non-object / unparseable content.
- **Rendered prompt** → `computePromptHash` — hashes the markdown byte-for-byte
  with **no** normalization.

```typescript
import {
  computeHash,
  computePromptHash,
  verifyHash,
  verifyPromptHash,
} from '@uluops/sdk-core/utils';

const yamlHash = computeHash(definitionYaml);        // 'sha256:...' (normalized)
const promptHash = computePromptHash(renderedPrompt); // 'sha256:...' (raw bytes)

// Verification is timing-safe and never throws on a malformed/wrong-length pin —
// it returns false (a clean refusal), so caller-supplied pins can't crash you.
verifyHash(definitionYaml, expectedHash);        // boolean
verifyPromptHash(renderedPrompt, expectedPromptHash); // boolean
```

> The `yaml` dependency is pinned exact (`2.9.0`) to match the version that
> produced the registry's stored hashes. Bumping it can change normalization and
> is guarded by golden fixtures captured from real published definitions.

### Decision Classification

`@uluops/sdk-core/decisions` is the shared register that maps an agent's decision string to a category. `@uluops/core` gates on it, and the UluOps tracker (ops-api) uses it to infer `allGatesPassed`. It is **subpath-only**: the root `@uluops/sdk-core` entry does not re-export it.

```typescript
import { classifyDecision, resolveDecisionCategory, buildVocabularyMap, type DecisionCategory } from '@uluops/sdk-core/decisions';

classifyDecision('PASS');     // 'positive'
classifyDecision('FAIL');     // 'negative'
classifyDecision('WARN');     // 'conditional'
classifyDecision('INVALID');  // 'invalid', since 0.20.0
classifyDecision('MAYBE');    // 'neutral' (not in the register)

// An agent's own vocabulary classifies its custom words.
const vocab = buildVocabularyMap({ decisions: { vocabulary: { positive: 'SOUND', negative: 'UNSOUND' } } });
classifyDecision('UNSOUND', vocab); // 'negative'

// On a result, prefer the category its producer stamped.
resolveDecisionCategory({ decision: 'UNSOUND', decisionCategory: 'negative' }); // 'negative'
```

| Category | Register strings | Meaning |
|---|---|---|
| `positive` | `PASS` `SHIP` `COMPLETE` `EXPLORED` `APPROVED` `PROCEED` | a passing verdict |
| `negative` | `FAIL` `FAILED` `BLOCK` `BLOCKED` | a failing verdict |
| `conditional` | `WARN` `HOLD` `PARTIAL` | a qualified verdict |
| `invalid` | `INVALID` | **not a verdict**: the run could not judge its target, because one of its own checks on its output or inputs failed and could not be corrected |
| `neutral` | anything else, or no decision | unknown to the register |

How the register is applied:
- **Matching is exact.** `classifyDecision('invalid')` and `classifyDecision(' INVALID')` are `neutral`. Callers that read decisions from free text, such as `@uluops/core`'s verdict reader, extract and upper-case a token first.
- **Register strings are reserved.** `buildVocabularyMap` silently drops a vocabulary entry that names a register string, `INVALID` included, in any slot. A definition therefore cannot relabel `FAIL` as a pass, or claim `INVALID`. The guard lives in `buildVocabularyMap`. A map you build yourself and pass to `classifyDecision` takes precedence over the register.
- **Gating is the consumer's rule.** The register assigns categories; each gate decides what a category does. `@uluops/core` and the tracker fail closed on `invalid` from the releases that adopt 0.20.0. Each treats `positive` as passing, and that includes `EXPLORED`.

> **Migrating to 0.20.0.** `DecisionCategory` gained `'invalid'`. A `Record<DecisionCategory, …>` or an exhaustive `switch` stops compiling, which shows you each site to update. Code that compares with `===` (`category === 'negative'`) compiles unchanged and treats `invalid` as "none of the above". At a gate, that means a run-invalid result passes. Audit every such comparison, and decide explicitly what `invalid` does there.

### Artifact Declarations

`@uluops/sdk-core/artifacts` (v0.21.0+) builds the artifact object the tracker stores with a run: what an agent instance reviewed, and at which revision. Every writer (`@uluops/ops-sdk`, `@uluops/core`, `ulu artifact describe`, registry-api's deep-analysis worker) uses these functions, so no writer computes its own `repo`, `path` or `hash`. The tracker refuses a non-canonical form with a 400 and never rewrites one.

It is **Node only**, **ESM only** and **subpath-only**: it shells out to `git` (any version with `rev-parse --path-format`, git ≥ 2.31) and reads the filesystem, so the root entry does not re-export it, and `require()` of it fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Without `git` on `PATH`, every target is treated as outside git (`local:` repos). Its types are type-only and safe in a browser.

```typescript
import { readFile } from 'node:fs/promises';
import { describeArtifact, describeRegistryArtifact } from '@uluops/sdk-core/artifacts';

// A file or directory. Call it before the agent starts: the hash is the revision at spawn.
const artifact = await describeArtifact({ target: 'specs/drafts/x-spec-v0_4_3.md', kind: 'spec' });
// { kind: 'spec', kindSource: 'caller', repo: 'github.com/uluops/uluops-specifications',
//   path: 'specs/drafts/x-spec-v0_4_3.md', hash: 'sha256:…',
//   revisionOf: 'specs/drafts/x-spec-v0_4_2.md', revisionOfSource: 'convention', role: 'primary' }

// A registry definition version (v0.22.0+): no git, no filesystem. Hash the YAML exactly as stored.
const storedYaml = await readFile('dogen-explorer.agent.yaml', 'utf8'); // or the registry's stored column
const def = describeRegistryArtifact({ org: 'ulu-labs', type: 'agent', name: 'dogen-explorer', version: '1.2.0', yaml: storedYaml });
// { kind: 'definition', kindSource: 'harness', repo: 'registry:registry.uluops.ai',
//   path: 'orgs/ulu-labs/definitions/agent/dogen-explorer@1.2.0', hash: 'sha256:…', role: 'primary' }
```

| Field | Rule |
|---|---|
| `repo` | **A checkout:** the `origin` remote as `host/owner/name`, lower-cased, with scheme, user, port and `.git` removed, so every clone and worktree of one remote gives the same value. In git without a remote, `local:<sha256>` of the main checkout's real path, shared by its worktrees; outside git, `local:<sha256>` of the directory holding the target. **A registry definition:** `registry:<host>`. The host is `registry.uluops.ai`, or `ULUOPS_REGISTRY_HOST` when it is set and not blank. A blank value falls back to the default, and `resolveRegistryHost()` reads it. Unlike a git remote, the host keeps its port (`localhost:3002`); a scheme, userinfo or path is dropped, whether it came from the variable or from the `host` option. |
| `path` | **A checkout:** relative to the checkout or worktree root, `/`-separated, NFC, after resolving symlinks (a target reached through a symlink declares the same artifact as its real path). The root itself is `.`, hashed as `tree:`. **A registry definition:** the org URL path `orgs/<org>/definitions/<type>/<name>@<version>`. `org` is the slug (`ulu-labs`), never the org id. The org is required because the registry is unique per org, and in production `https://registry.uluops.ai/<path>` is the definition's page. |
| `hash` | A file: `sha256:` of its bytes. A directory: `tree:`, the sha256 of a manifest of `path NUL sha256 NUL` per regular file, sorted by UTF-8 bytes, skipping symlinks and `.git`, `node_modules` and `dist` at any depth. A registry definition: `sha256:` of the stored YAML bytes, raw. This is not `computeHash`, which normalizes and is also written `sha256:`, so never compare the two. |
| `hashError` | Set instead of `hash` when the target is missing, unreadable, or a directory over 100,000 files. |
| `revisionOf` | The predecessor's path. By default, from the versioned-filename convention: the nearest lower `-vMAJ_MIN_PATCH` file of the same stem and extension, in the same directory or the matching `drafts/` ↔ `completed/` one (`revisionOfSource: 'convention'`). Pass a path to name it yourself (`'caller'`), or `null` for none. Registry artifacts carry none. |

> **Needs ops-api 4d4b150a or later** for a repository-root target (`path: '.'`). An older server refuses it with a 400.

Errors you can catch, all from `@uluops/sdk-core/artifacts`:
- `ArtifactDescribeError`, for a caller error:
  - **From `describeArtifact`:** a missing `target`, a `kind` outside `ARTIFACT_KINDS`, or a `revisionOf` outside the repo or at its root.
  - **From `describeRegistryArtifact`:** a missing field; a field that is not one path segment (a `/`, `\`, `@`, `.`, `..`, or leading or trailing whitespace); an `org` that is not a slug; or a host with no host part. The host message names the option or `ULUOPS_REGISTRY_HOST`, whichever supplied it.
- `RepoCanonicalizationError`: the `origin` remote has no `host/owner/name` reading, or `registryRepo` was called directly with a host that has no host part. The message redacts any credentials in the URL (`https://***@…`).
- `ArtifactHashError`: raised inside `hashTree` (over `TREE_MAX_FILES`). `describeArtifact` never throws for an unhashable target: it returns `hash: null` and a `hashError`.

The lower-level functions take explicit roots:
- `hashTree(root, dir)` hashes `dir` with paths relative to `root` (from `locateRepo(target, isDirectory)`).
- `hashFile(file)` and `hashBytes(bytes)` hash content only.
- `toRepoPath(root, abs)` gives the repo-relative form.
- `parseVersionedName(name)` and `counterpartDir(dir)` are the pieces `conventionPredecessor` uses.
- `registryRepo(host)` takes an explicit host and never reads the environment.
- `REPO_ROOT_PATH` is `'.'`.

Exported types for writers:
- `ArtifactDeclaration` is what you send; `ArtifactRead` is what the tracker returns.
- `DescribeArtifactOptions` and `DescribeRegistryArtifactOptions` are the option shapes.
- `ArtifactKind`, `ArtifactKindSource`, `ArtifactRevisionOfSource`, `ArtifactRole` and `ArtifactProvenance` are the field vocabularies.
- `RepoLocation` is what `locateRepo` returns.
- `StageRole` and `RunPurpose` are the run fields.

Decision numbers in the TSDoc and CHANGELOG (`D57`, `D71`, …) refer to the UluOps effectiveness-analytics specification, where each rule's reasoning is recorded.

Limitations:
- A remote with a subgroup (`host/group/sub/name`) keeps only its first and last segments, because the tracker's form is three segments. Two such projects with the same group and name would share a `repo`.
- The `tree:` ignore list is fixed. `.gitignore` is not read, so untracked output under another name (`coverage/`) changes a directory's hash.

## Package Exports

| Export Path | Contents |
|------------|----------|
| `@uluops/sdk-core` | HttpClient, errors, config, utils, `parseResponseContext`/`attachResponseContext`. Not the decision register: import it from `/decisions` |
| `@uluops/sdk-core/http` | `HttpClient` (incl. `requestStream`/`getStream`), `RequestStreamOptions`, `ApiKeyAuth`, `JwtSessionAuth`, `createAuthStrategy`, `SecurityEvent` types |
| `@uluops/sdk-core/errors` | `SdkApiError` + all error subclasses, `createErrorFromStatus`, type guards |
| `@uluops/sdk-core/config` | `loadCredentials`, `loadConfig`, constants, `EnvVarConfig` |
| `@uluops/sdk-core/config/constants` | Shared constants without the loaders: `SDK_CORE_VERSION`, timeout, retry and backoff defaults, API key prefix and length, `CONFIG_PATHS` |
| `@uluops/sdk-core/decisions` | `classifyDecision`, `resolveDecisionCategory`, `buildVocabularyMap`, `DecisionCategory`, `DecisionVocabularyMap` ([Decision Classification](#decision-classification)) |
| `@uluops/sdk-core/artifacts` | Node only. `describeArtifact`, `describeRegistryArtifact`, `locateRepo`, `canonicalRemote`, `redactRemote`, `registryRepo`, `resolveRegistryHost`, `DEFAULT_REGISTRY_HOST`, `REGISTRY_HOST_ENV`, `localRepo`, `hashFile`, `hashTree(root, dir)`, `hashBytes`, `toRepoPath`, `conventionPredecessor`, `parseVersionedName`, `counterpartDir`, `ARTIFACT_KINDS`, `REPO_ROOT_PATH`, `TREE_MAX_FILES`, `TREE_IGNORED_NAMES`, the errors `ArtifactDescribeError`, `RepoCanonicalizationError`, `ArtifactHashError`, and the types listed under [Artifact Declarations](#artifact-declarations) ([Artifact Declarations](#artifact-declarations)) |
| `@uluops/sdk-core/utils` | `createLogger`, `redactSensitive`, `sanitizeString`, `sleep`, `retry`, `toQuery`, `computeHash`, `computePromptHash`, `verifyHash`, `verifyPromptHash` |

## Extending for Your SDK

This package is designed to be extended, not used directly by end users. Here's the pattern used by `@uluops/ops-sdk` and `@uluops/registry-sdk`:

### 1. Extend HttpClient with SDK defaults

The [Quick Start](#building-an-sdk-on-top-of-sdk-core) subclass is the pattern. In a real SDK, take `sdkVersion` and the default `baseUrl` from your own generated constants, and spread `config` **before** the fixed fields so a caller cannot override `sdkName`.

### 2. Alias the base error class

```typescript
// my-sdk/src/errors/errors.ts
export {
  SdkApiError as MyApiError,
  isSdkApiError as isMyApiError,
  ValidationError,
  NotFoundError,
  // ... all other errors
} from '@uluops/sdk-core/errors';
```

### 3. Wrap config loaders with SDK-specific env vars

Pass your own `EnvVarConfig` to `loadConfig` / `loadCredentials`, as in [Configuration](#configuration), and fix your default `baseUrl` there (`defaults: { baseUrl }`).

### 4. Re-export shared utilities

```typescript
// my-sdk/src/utils/helpers.ts
export { sleep, retry, truncate, isPlainObject, isUuid } from '@uluops/sdk-core/utils';

// Add SDK-specific helpers
export function myCustomHelper() { /* ... */ }
```

### 5. Auth strategy access (for login flows)

`HttpClient` exposes its auth strategy so an SDK subclass can implement a `login()`
method that swaps the credential in place after authenticating:

```typescript
import { JwtSessionAuth } from '@uluops/sdk-core/http';

class MyHttpClient extends HttpClient {
  async login(email: string, password: string): Promise<void> {
    const auth = new JwtSessionAuth(this.createFetchClient(), { email, password });
    await auth.refresh();          // performs the login POST against authBaseUrl
    this.setAuthStrategy(auth);    // subsequent requests use the session token
  }
}

client.getAuthStrategy();  // AuthStrategy | null — current credential strategy
client.getAuthBaseUrl();   // string — the auth endpoint origin (for temp clients)
```

`setAuthStrategy` performs no authorization check of its own — replacing the
credential is an intentional trusted-caller capability (the caller already holds
the client reference). Because the swap changes which credential every subsequent
request carries, it emits an [`auth_strategy_replaced`](#security-events) security
event so embedders can observe and correlate credential changes.

## Per-response organization context (v0.18.0+)

```typescript
import { HttpClient } from '@uluops/sdk-core/http';

const client = new HttpClient({
  baseUrl: 'https://api.example.com/v1',
  sdkName: 'my-app', sdkVersion: '1.0.0', loggerPrefix: '[my-app]',
  apiKey: 'ulr_your-api-key-here',
});
const response = await client.request<{ items: string[] }>(
  'GET', '/items', undefined, { withResponseContext: true },
);
console.log(response.data.items);
console.log(response.context?.orgSlug); // Authenticated server context, if available
```

The opt-in `request` overload returns `{ data: T, context: ResponseContext | null }`.
Existing calls still return `T`. Context contains `version: 1`, `orgSlug`, and
`source` (`bound-key`, `request`, or `personal-default`), parsed from the response's
three `X-UluOps-*` headers. It is independent of the organization requested by the
client and is not a new authorization credential.

To read the same context from a `Response` you fetched yourself, call
`parseResponseContext(response.headers)`, which returns `ResponseContext | null`.
`attachResponseContext(error, context)` sets `responseContext` on an SDK error;
the client uses it on HTTP and parse errors. Both are exported from the root entry.

Metadata belongs to that response; concurrent calls never share a last-response
slot. Missing, partial, unsupported-version or malformed headers yield `null`
without discarding successful data. HTTP and JSON-parse errors carry optional
`responseContext`; that context does not prove a mutation committed. Network
failures have no authenticated response context. Raw/binary methods retain their
existing return shapes. When combined with `rawEnvelope: true`, `data` contains
the full parsed JSON envelope instead of the usual unwrapped payload.

### Structured error compatibility

`NotFoundError` (404) and `ConflictError` (409) retain the API's specific `code`
and `details`, including versioned idempotency refusals. Generic `NOT_FOUND` and
`CONFLICT` codes remain the defaults when the server supplies no code. Consumers
that branch only on those generic codes should use the typed error class or HTTP
status for broad handling, and the specific code for a targeted remedy. Existing
constructor arguments remain valid; new code/details arguments are optional.

## License

MIT License - see [LICENSE](./LICENSE) for details.
