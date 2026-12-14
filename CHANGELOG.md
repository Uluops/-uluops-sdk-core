# Changelog

All notable changes to `@uluops/sdk-core` will be documented in this file.

## [Unreleased]

## [0.25.0] — 2026-12-14

### Added

- **`ServiceCredentialAuth` and the `serviceCredential` field** (mcp-uluops-ai P1a-1, spec §6.2, R1; review tracker `-uluops-sdk-core` p1a1-r1). The remote MCP host calls the APIs as `Authorization: Bearer ulsvc_…`. The strategy is selected only by the explicit `serviceCredential` field on `AuthConfig` / `HttpClientConfig`, never by a value's prefix: `ApiKeyAuth` still refuses `ulsvc_`, so a service credential pasted where an API key belongs is refused, not sent. `canRefresh()` returns false, as `ApiKeyAuth`'s does, so a 401 surfaces at once with an `auth_failure` event and no re-login (a rotated or revoked credential has no re-login that could recover it). Format: `ulsvc_` + at least 16 base64url characters; a non-string is a `ClientRefusedError`, not a `TypeError`.
- **`accessToken` on `HttpClientConfig`**, sent as `X-Ulu-Access-Token`: the delegated user's `uloa_` token, which the APIs accept only beside the service credential. It requires `serviceCredential` (alone it throws at construction) and is sent only while the live strategy is the exact `ServiceCredentialAuth` instance the client built: `skipAuth` drops it, and a `setAuthStrategy` swap to any other strategy stops it, including a different service credential or a custom strategy reporting the same type (swapping the original instance back resumes it). `serviceCredential` without `accessToken` is valid: it is the shape `GET /auth/service-check` takes. Format: `uloa_` + at least 16 base64url characters; a refusal never echoes the value.
- **`AuthFailureEvent.accessTokenSent`** (`true` when present). With the access token sent, a 401 may be the user's short-lived token rather than the service credential, so the event says so and both the event message and the `UnauthorizedError` name "service credential or delegated access token". A host keying alerts on `authType: 'service_credential'` alone would otherwise page on every routine token expiry (review p1a1-r1).
- **`SERVICE_CREDENTIAL_PREFIX`, `ACCESS_TOKEN_PREFIX`, `MIN_DELEGATED_CREDENTIAL_BODY_LENGTH`** (16, the width `sanitizeString` redacts, so any value the SDK accepts is one it redacts).

### Security

- **The object sanitizers redact `serviceCredential` / `service_credential` and `X-Ulu-Access-Token` keys** (`sanitizeForLog`, used on every logger argument, and `sanitizeForDisplay`, used on error `details`). They redact by key name and do not scan string leaves, so without these keys a headers record or client config passed to a logger, or a server error echoing either field, would carry both credentials in clear (`accessToken` was already covered).

### Changed

- **`ConcreteAuthType` (and so `AuthType`) gains `'service_credential'`.** Type-level breaking for a consumer with an exhaustive `switch` over it, or one that narrows `getType()` to `'api_key' | 'session'`: ops-sdk's and registry-sdk's `getAuthType()` declare exactly that return type and need widening when they take this version. Runtime values for existing credentials are unchanged.
- **`serviceCredential` combined with `apiKey`, `sessionToken`, `email` or `password` throws** `ClientRefusedError` in `createAuthStrategy` and `HttpClient`. The user-credential priority chain (`apiKey > sessionToken > email/password`) is unchanged; the service credential sits outside it because a config naming both a delegation credential and a user credential has no single meaning. A sibling counts when it is present at all, even as `''`: an empty credential beside the service credential is a misconfiguration, not a value to ignore. An empty `serviceCredential: ''` is refused, not read as "no credentials".
- **A caller-supplied `X-Ulu-Access-Token` is refused**, in any letter case, in `defaultHeaders` at construction and in per-request `headers` on `request`, `requestRaw`, `requestBinary` and `requestStream`, through the same check as `X-Forwarded-For` (spec §6.2: "The same rule applies to `X-Ulu-Access-Token`"; 0.24.0 refused `X-Forwarded-For` only). Breaking for any caller that set the header by hand; `accessToken` replaces it.

## [0.24.0] — 2026-12-13

### Added

- **`ClientRefusedError`, `isClientRefusedError` and `ERROR_CODES.CLIENT_REFUSED`** (consumer-validate run #7). The SDK refused caller input and sent nothing. It extends `ValidationError`, so existing `isValidationError` catches still match it, and keeps `statusCode` 400; `code` is `CLIENT_REFUSED`, there is no `requestId`, and `isClientRefusedError` (or `name === 'ClientRefusedError'` across two sdk-core copies) tells it from a 400 the API sent. Not `code` alone: `createErrorFromStatus` keeps a server's own code. Before, a refusal was a `ValidationError` with a synthetic 400 and no request id, the same shape as a server rejection, so a consumer could not tell sent-and-rejected from never-sent without matching the message. ops-mcp reported these refusals as API rejections for that reason.
- **`MAX_TIMEOUT_MS`** (2^31-1), the largest `timeout` `HttpClient` accepts. See Changed.
- **`forwardedFor` on `HttpClientConfig`** (mcp-uluops-ai P1a-0-1, spec §6.2). A server that calls the API for a user (the remote MCP host) passes the user's IPv4 address; it is sent as `X-Forwarded-For` on every request, so the API's per-address limits key per caller. Validated with `net.isIPv4`: an IPv6 address (including `::ffff:` mapped), a list, a leading zero, whitespace, or anything else throws `ClientRefusedError` at construction.

### Changed

- **Every refusal of caller input before sending is a `ClientRefusedError`.** `HttpClient`'s `baseUrl` / `authBaseUrl` and `defaultHeaders` checks threw a plain `Error`; they now throw `ClientRefusedError` with the same messages, so `catch (e: Error)` is unaffected and `isSdkApiError` / `isValidationError` now match them. The refusals that were already `ValidationError` (a malformed or missing `apiKey` in `ApiKeyAuth`, an empty session token, `validateCredentials` with no credentials) keep their class ancestry and `statusCode`, **but their `code` changes from `VALIDATION_ERROR` to `CLIENT_REFUSED` and their `name` to `ClientRefusedError`**. A consumer testing `code === 'VALIDATION_ERROR'` or `name === 'ValidationError'` for those refusals stops matching; test `isValidationError(e)` or `isClientRefusedError(e)` instead. `createAuthStrategy` with no credentials and `loadConfig` with no base URL also move from `Error` to `ClientRefusedError`. A 400 from the API is still a plain `ValidationError` with code `VALIDATION_ERROR`.
- **Breaking: an out-of-range `timeout` is refused at construction** (consumer-validate run #7). `0`, a negative number, `NaN`, `Infinity` or anything above `MAX_TIMEOUT_MS` throws `ClientRefusedError`. Before, they were accepted and Node's `setTimeout` turned each into 1 ms, so every request aborted at once with a `TimeoutError` naming a time that was never waited.
- **A caller-supplied `X-Forwarded-For` is refused.** In `defaultHeaders` it throws at construction; in per-request `headers` it throws `ClientRefusedError` before sending, on `request`, `requestRaw`, `requestBinary` and `requestStream` alike (the check sits where per-request headers meet the defaults). Breaking for any caller that set the header by hand; `forwardedFor` replaces it.
- **Endpoints whose path does not survive URL parsing are refused** (review run #6). The URL parser strips tab and newline anywhere and space at the ends before it resolves dot segments, so `/defs/.\t.` or `/defs/.. ` passed the dot-segment check and landed a segment up. The joined URL is now parsed and must keep every `/` the base and endpoint contributed, so a raw `\` (which the parser turns into `/`) is refused too. A segment with malformed percent-encoding (`%ZZ`) is refused rather than checked as raw text. Encoded arguments are unaffected: `encodeURIComponent` turns all of these into escapes.
- **Endpoints with a dot segment are refused** (R4-L13). An id or name argument of `.` or `..`, percent-encoded or not, or one containing `/..` (`encodeURIComponent('a/..')`), throws `ClientRefusedError` before a URL is built. `encodeURIComponent('..')` is `..`, which URL normalization resolves, moving the request up one segment. Dots elsewhere (`v1.2.0`, `...`, `.hidden`) and in the query string are unaffected.

### Fixed

- **The no-credentials error named a dead link.** `createAuthStrategy` told users to generate a key at `https://console.uluops.com/settings/api-keys`, a host with no DNS record. It now names `https://app.uluops.ai/settings/api-keys`, the dashboard page the docs and ops-mcp already use.
- **`sanitizeString` let about half of bare `ulr_` keys through.** Keys are `ulr_` + 32 base64url characters, but the pattern was `ulr_[a-zA-Z0-9]{20,}`: a key with `-` or `_` in its first 20 characters (about 47% of keys) did not match and passed through whole. It now matches `[A-Za-z0-9_-]{16,}`: 16, because `MIN_API_KEY_LENGTH` (20) counts the prefix, so the shortest key `ApiKeyAuth` accepts has a 16-character body, which `{20,}` also missed.
- **Bare delegated tokens are redacted** (SA-M3): `uloa_`, `ulor_` and `ulsvc_` join `ulr_` in the same pattern. Before, they were redacted only in the `Bearer`/`authorization`/`token=` forms.

## [0.23.0] — 2026-11-30

### Added

- **`describeRegistryArtifact` takes `previousVersion`** (effectiveness-analytics D78). With it, the declaration carries `revisionOf: orgs/<org>/definitions/<type>/<name>@<previousVersion>` and `revisionOfSource: 'caller'`, so successive versions of one definition form one revision chain. This is the registry counterpart of the versioned-filename convention (D14). The writer looks the version up; this function does not. A `previousVersion` equal to `version`, blank, or not one path segment throws `ArtifactDescribeError`. Without it, nothing changes: no `revisionOf`.

### Changed

- **`<host>` is documented as an identity, not a locator** (D72 as amended). It names one registry instance, the same for every writer; that `registry.uluops.ai` is also the production page host is a convenience nothing relies on. `ULUOPS_REGISTRY_HOST` may be any stable name for a local or staging registry. Docs and TSDoc only; behaviour is unchanged.

### Fixed

- **`resolveRegistryHost` had two stacked doc comments**, so its description never reached the editor hover. They are now one.

## [0.22.0] — 2026-11-30

### Added

- **`host` is optional; `resolveRegistryHost()` supplies it** (D72). It reads `ULUOPS_REGISTRY_HOST` (`REGISTRY_HOST_ENV`), else `registry.uluops.ai` (`DEFAULT_REGISTRY_HOST`).
  - A blank value falls back to the default.
  - The variable is normalized exactly like the `host` option: scheme, userinfo and path are dropped, the host is lower-cased, and a port is kept (`localhost:3002`).
  - An explicit `host` still wins.
  - The host is part of the artifact's identity. Two writers set to different values for the same registry would split one definition version into two artifacts, so use the override only for a registry that really is another one.

### Changed

- **Breaking: `describeRegistryArtifact` requires `org`, and its `path` is the definition's org URL path.**
  - The path was `<type>/<name>@<version>` and is now `orgs/<org>/definitions/<type>/<name>@<version>`. In production, `https://registry.uluops.ai/<path>` is the definition's page.
  - `org` must be the org's slug (`ulu-labs`): lower-case letters, digits and hyphens. An org id or a mixed-case name throws `ArtifactDescribeError`.
  - `org`, `type`, `name` and `version` must each be one path segment: no `/`, `\` or `@` (an `@` would make `name@version` ambiguous), not `.` or `..`, no edge whitespace. Anything else throws `ArtifactDescribeError`.
  - *Why:* the registry is unique per org, and the old path named none. Two orgs' `agent/foo@1.0.0` would have read as one artifact with two revisions, and deleting a version freed the name for another org. (Effectiveness-analytics spec D71, Alex 2026-11-30; pre-implementation review run #18, tracker `packages/-uluops-analytics`.)
  - *Who is affected:* no published consumer called it, so no stored artifact uses the old path and nothing needs migrating. The first caller is registry-api's deep-analysis worker. (Search of `src` across cli, core, ops-sdk, ops-mcp, registry-sdk, agent-metrics, registry-api and ops-api, 2026-11-30.)
- **A host with no host part now throws `ArtifactDescribeError` naming its source.** For example, `ULUOPS_REGISTRY_HOST='https://'` gives `ULUOPS_REGISTRY_HOST 'https://' has no host part (…)`. The README lists this class for this function, but the host check used to surface `RepoCanonicalizationError: registry host is empty`, which named neither the variable nor the value. `registryRepo` called directly still throws `RepoCanonicalizationError`, with the redacted input.

### Fixed

- **`registryRepo` kept userinfo.** `https://user:token@registry.example` became `registry:user:token@registry.example`, which sent the credential in the request body and drew a 400 whose message ("with a lower-case host") hid the cause. Userinfo is now dropped, as `canonicalRemote` already did for git remotes.
- **The `ArtifactDeclaration.path` doc described the pre-0.22.0 registry form.** The type's doc now states the org URL path.
- **`canonicalRemote` had no doc comment.** Its block sat above `redactRemote`'s and attached to nothing. `describeArtifact`, `describeRegistryArtifact` and `resolveRegistryHost` gain `@param`, `@returns`, `@throws` and `@example`, so the editor hover carries the contract.
- **The README's registry example used an undefined `storedYaml`.** It now defines it. The README also lists every artifacts export, says the subpath is ESM-only, and states the host and port rules. It also drops its version markers (`v0.21.0+`, `0.15.0+`, …) and migration notes: what changed in which release, and how to migrate, live in this CHANGELOG (the 0.20.0 `invalid`-category note is under [0.20.0]).

*Found by consumer-validate run #5 (tracker `-uluops-sdk-core`) before publish.*

## [0.21.1] — 2026-11-27

### Fixed

- **`describeArtifact` refused every target reached through a symlink.** `locateRepo` returns the repository root as a real path, but the target was used unresolved, so a symlinked path (on macOS, everything under `/tmp` and `/var`; anywhere, a symlinked checkout) read as outside its own repository and threw `ArtifactDescribeError: target '…' is not inside its repository root '…'`. The target, and a predecessor passed as `revisionOf`, are now resolved to real paths first; a target missing at spawn resolves through its parent directory. **What a 0.21.0 caller saw:** `ulu artifact describe` failed with that error, and `@uluops/core` 0.60.0, which drops an artifact it cannot declare rather than the run, saved such runs with no artifact (counted in A5). Declarations of real, unsymlinked paths are unchanged, byte for byte.
  - *Why the tests missed it:* the suite realpaths its own temp directory, so no test reached a target through a symlink. Two tests now do (git and non-git, file, directory, root, missing target, caller `revisionOf`); both fail against 0.21.0.
  - *Found by:* agent-metrics' P4-4 tests (effectiveness-analytics checklist), whose temp directories under `/var/folders` are reached through `/var → /private/var`.

## [0.21.0] — 2026-11-26

### Added

- **`@uluops/sdk-core/artifacts`: the shared artifact-declaration functions** (effectiveness-analytics spec v0.4.3 §4.2, D28, D44, D57; checklist P3-2). The tracker (ops-api, migration 106) now stores what each run's agent instances reviewed: a canonical `repo`, a repo-relative `path`, the `hash` at spawn and an optional `revisionOf`. It refuses a non-canonical value with a 400 and never rewrites one, so every writer must compute the same value. These functions are that single implementation; `@uluops/ops-sdk`, `@uluops/core` and `ulu artifact describe` import them.
  - `describeArtifact({ target, kind })` returns the whole declaration. A target it cannot hash (missing, unreadable, a directory over 100,000 files) gets `hash: null` and a `hashError`, which the tracker accepts; it does not throw.
  - `describeRegistryArtifact` covers a registry definition version: `registry:<host>`, `<type>/<name>@<version>` (the org URL path from 0.22.0), sha256 of the raw YAML. This hash is not `computeHash`, which normalizes YAML for the registry's content address.
  - `locateRepo` / `canonicalRemote`: every remote spelling (ssh, scp-like, https with credentials, `.git` or not) and every clone and worktree of one remote give one `host/owner/name`. Without a remote, worktrees share one `local:` value.
  - `hashTree`: the `tree:` manifest hash, whose serialization is locked by a golden test because it is a stored contract.
  - `conventionPredecessor`: the D14 versioned-filename convention for `revisionOf`.
  - A target that is the repository root gets `path: '.'` (D65), hashed as a `tree:` over the whole checkout. **ops-api accepts `.` from 4d4b150a**: against an older server the save is a 400.
  - The wire types (`ArtifactDeclaration`, `ArtifactRead`, `StageRole`, `RunPurpose`, …), type-only.
- **Errors are safe to log and say what to send.** A remote with embedded credentials (`https://user:token@…`) is redacted in every error (`redactRemote`, exported), and the message names the repository and the expected remote forms. `describeArtifact` and `describeRegistryArtifact` check their required options and `kind` at runtime (JavaScript callers, values from flags or config) and throw `ArtifactDescribeError` naming the option and the valid kinds, instead of a Node `TypeError` or a declaration the tracker would refuse. *(Found by the pre-publish dx-validator run, tracker `-uluops-sdk-core` run #4.)*
- **Node only, subpath only.** It imports `node:child_process` and `node:fs`, so the root entry does not re-export it, and browser bundles of the root (uluops-docs) are unaffected.

## [0.20.0] — 2026-11-08

### Added

- **A fifth decision category, `invalid`, with one reserved register string, `INVALID`** (ADL S2b spec v0.3.16, OQ-47a–c, ruled 2026-11-07). `classifyDecision('INVALID')` returns `'invalid'`. An agent writes `INVALID` when one of its own `run` auto-fails, a check on the run's output or inputs rather than on the target, fails and cannot be corrected. The run could not judge, so it states no verdict on the target. `buildVocabularyMap` ignores `INVALID` in every `decisions.vocabulary` and `completion.vocabulary` slot, as it does every register string, so no definition can claim it.
  - *Why one string in the register and not a per-agent token:* the tracker classifies a saved decision by its string alone, with no per-agent map, so a per-agent token would read neutral there.
  - *Why not `negative`:* a scored negative only caps a workflow phase at `warned`, and it would record a fault in the run as a verdict on the target.
- **README: a Decision Classification section and a `/decisions` row in Package Exports.** The subpath has shipped since 0.16.0 and the README never mentioned it. The section covers the five categories, exact matching, the vocabulary guard and the 0.20.0 migration. It also documents `parseResponseContext`/`attachResponseContext` and `@uluops/sdk-core/config/constants`.

### Changed

- **`DecisionCategory` is widened to `'positive' | 'negative' | 'conditional' | 'neutral' | 'invalid'`.** `decisionCategory` does not cross the tracker wire: the tracker sees only the string `INVALID`, which an older sdk-core classifies `neutral`. `@uluops/core` gates fail closed on `invalid` from the release that adopts this one.
- **The core register is one table** (`CORE_REGISTER`). Both the classifier and the vocabulary guard read it. Before, the classifier used a `switch` and the guard a separate `Set`, which agreed only because nobody had edited one without the other. No string changes category.
- **Module and type documentation rewritten.**
  - The header now lists what the register holds (phase outcomes are not in it) and gives the lookup order per function.
  - `buildVocabularyMap`'s doc block now sits on the function. It had been attached to the constant above it, so IDE hovers showed nothing.
  - The guard is documented as `buildVocabularyMap`'s: a map you build yourself is trusted as given.
  - `DecisionCategory` has its own doc.
  - The claim that "gates treat it as fail-closed" now says each consumer's gate must, and names the ones that do.

### Migration

- A `Record<DecisionCategory, …>` or an exhaustive `switch` stops compiling, which is intended: each such site must decide what `invalid` does.
- **A category comparison with `===` compiles unchanged and treats `invalid` as "none of the above".** At a gate, that means a run-invalid result passes. Audit each such site before taking this version.

### Fixed

- **`retry(fn, { maxRetries: 0 })` makes one attempt.** Before, the loop never ran: `fn` was never called and the promise rejected with `undefined`. `maxRetries` is an attempt count floored at 1, as `HttpClient`'s `retries` already was. Any other value behaves as before.
- **`Invalid baseUrl` errors name the expected form** (`… (expected an absolute URL such as https://api.uluops.ai/api/v1)`). A consumer matching the message exactly will see the longer text; `/Invalid baseUrl/` still matches.
- **README corrections:**
  - `retries` counts attempts, not re-tries: `retries: 3` is one try plus up to two retries, and `0` and `1` behave the same.
  - A `NetworkError` is retried for GETs, and for mutations only with `retryMutations` (it said "always retried").
  - `TimeoutError.statusCode` is `-1`, a sentinel (it said `0`).
  - The root entry does not re-export the decision register (it said "Everything").
  - The stale "Current version: 0.19.0" line is removed; the npm badge shows the version.
  - The error-handling quick start names where `client` comes from.
- **SCOPE.md** lists the decision register among the package's responsibilities, and `ops-uluops-api` among its direct consumers.

## [0.19.0] — 2026-10-03

### Changed

- **`SdkApiError.isRetryable()` honours a server opt-out: `details.retryable === false` makes any error non-retryable**, whatever its status code. Only a literal `false` opts out; a missing key or a string leaves the status-code rule (502/503/504/429) in force, so every existing 503 still retries. Why: the tracker's version-dispositions route (definition-version-comparison spec v0.10.0 §3 D7, §11 item 11) answers 503 `busy` when its deliberately small isolated pool is saturated and 503 `query_timeout` when a query exceeds its budget. A retry re-queues load on the pool that just refused it — three GETs per refusal at the default `retries: 3` — so the route marks those responses non-retryable and the client must obey. Semantics note: this changes what `isRetryable()` means without changing its signature — it is no longer a pure function of `statusCode`. A consumer that reimplements retry by status code alone (rather than calling `isRetryable()`) will still retry these responses.
- **`ServiceUnavailableError` retains the server's `details`** (502, 503 and 504, all of which `createErrorFromStatus` maps to this class). Before, the constructor took only `retryAfter` and every other detail was discarded, so the opt-out above could never be seen and `details.reason` (`busy`, `query_timeout`) never reached the MCP or CLI for a typed message. `retryAfter` is merged in and wins on conflict, so `details.retryAfter` and the `retryAfter` property still agree. The constructor gains a fourth optional `details` parameter; the three-argument form is unchanged. `code` is still always `SERVICE_UNAVAILABLE` and `statusCode` is still 503 for 502/504 — neither is changed here.

## [0.18.1] — 2026-09-30

### Fixed

- Preserve API cause codes and structured details on HTTP 400, 422, and 429 errors, so SDK and MCP consumers can choose the correct recovery action.
- Use the error body's request ID when the `x-request-id` header is absent, while keeping the header authoritative when present.

## [0.18.0] — 2026-09-19

### Added

- Add opt-in `request(..., { withResponseContext: true })` envelopes and same-response error metadata. Missing or malformed headers yield null without discarding successful data; concurrent calls keep independent context. Existing plain/raw/binary return shapes remain unchanged.

### Changed

- Preserve API-specific 404 and 409 codes/details in `NotFoundError` and `ConflictError`, including organization authorization failures and versioned idempotency refusals. Generic codes remain defaults when omitted by the server. Callers matching only generic codes should use typed classes/status for broad handling. Constructors remain backward-compatible.

### Fixed

- **`package.json` `repository`/`homepage`/`bugs` now point at the public repo, `github.com/Uluops/-uluops-sdk-core`** — it pointed at {'type': 'git', 'url': 'https://github.com/uluops/uluops.git', 'directory': 'packages/sdk-core'}, which npm renders as the package's GitHub link (2026-09-16, found while adding npm + GitHub links to every SDK page on docs.uluops.ai).

## [0.17.0] — 2026-08-21

### Changed

- **`ForbiddenError` retains the API's structured `code` and `details`** (RE-PROBE-02 N1).
  `createErrorFromStatus` passed both to every other 4xx class but dropped them on 403, hardcoding
  `code: 'FORBIDDEN'` and `details: undefined`. A tier-gate denial (`TIER_REQUIRED` with
  `{required, current, feature, hint?, upgradeUrl?}`) and a role denial (`ROLE_REQUIRED` /
  `INSUFFICIENT_ROLE`) were therefore indistinguishable from a generic access-denied by the time
  any consumer saw them — which is why the ops MCP's 403 suggestion argued against the tier limit
  it was attached to. Constructor signature is backward-compatible (two new trailing optional
  params); `code` still defaults to `FORBIDDEN` when the API sends none. Semantics note: a
  consumer branching on `err.code === 'FORBIDDEN'` no longer matches tier/role denials —
  workspace census 2026-08-21 found zero such branches.

## [0.16.0] — 2026-07-22

### Added

- **`request(..., { rawEnvelope: true })`** — return the full parsed JSON body without
  the `{ data: T }` unwrap, on the fully resilient request path (retry/backoff, 401
  refresh, rate-limit tracking — unlike `requestRaw`, which bypasses all three). For
  endpoints that put meaningful siblings beside `data`; the first consumer is
  `@uluops/ops-sdk` ≥5.18.0 reading the update-run `analysisWrite` echo. *(Entry added
  retroactively 2026-08-20 — the feature shipped in this release undocumented, and its
  absence here caused a census to conclude no envelope-aware read existed.)*
- **`@uluops/sdk-core/decisions`** — the canonical decision-classification
  module (`classifyDecision`, `resolveDecisionCategory`, `buildVocabularyMap`,
  `DecisionCategory`, `DecisionVocabularyMap`), moved verbatim from
  `@uluops/core`'s executor (OQ-1b of ops-uluops-api's
  save-run-decision-semantics spec v0.2.1). The module is pure and
  dependency-free; it lives here so consumers like the ops API can take the
  canonical register on a thin edge instead of core's AI-SDK stack.
  `@uluops/core` ≥0.35.0 re-exports it path-compatibly.

### Changed

- **Core register extended** (core issue `44a7a67c`): `APPROVED`/`PROCEED`
  classify **positive**, `BLOCKED` classifies **negative** — genuine validator
  gate verdicts (pre-implementation-architect, gate agents) that previously
  classified neutral and read as non-gating. The CWE-345 anti-remap guard
  covers all three. Downstream effect for register consumers: submission-path
  `allGatesPassed` now reports `true` for APPROVED/PROCEED results and
  executor gates treat BLOCKED as negative — intended corrections.

## [0.15.0] — 2026-07-06

Ships as MINOR: purely additive streaming surface. Driven by the ops-api dataset
export spec (`ops-dataset-export-spec-v0_3_1`, §7): BFF passthrough, CLI, and MCP
consumers need a resilient way to obtain an unconsumed `Response` for body
passthrough, without reimplementing auth, redirect rejection, error mapping, and
security-event emission per consumer — the exact duplication sdk-core exists to
prevent. (The dashboard export route ships its own raw-fetch passthrough for now;
this transport is the path CLI/MCP and a future SDK-based BFF will take.)

### Added

- **`requestStream(method, endpoint, options?)` / `getStream(endpoint, params?,
  options?)`.** Run the full resilience loop **through headers** — transient-error
  retry with backoff/Retry-After, deduplicated 401 token refresh, redirect
  rejection before any body or header consumption, rate-limit tracking, and
  security-event emission — then return the redirect-checked, 2xx-guaranteed
  `Response` with `.body` unread. Non-2xx responses buffer the JSON error body
  and throw the same typed `SdkApiError` hierarchy as `request()`. Contract after
  handoff: **no retry ever** (a stream that dies after 2xx headers is the
  consumer's integrity problem), the internal timeout is released (it covers
  time-to-headers only), and body cancellation belongs to the caller via
  `options.signal` — an `AbortSignal` composed into the fetch for its full
  lifecycle, aimed at BFF idle-watchdog use.
- **`RequestStreamOptions`** exported from the root and `/http` barrels.

### Changed

- **No behavior change for `request()`.** The internal attempt loop was
  generalized over "produce a `Response`" (`runWithResilience`) and the pre-body
  half of `doFetch` extracted (`doFetchCore`) so buffered and streaming paths
  share one resilience implementation. Retry counts, backoff and Retry-After
  preference, refresh dedup and its `refreshAttempted` `auth_failure` gate,
  security-event emission points, redirect rejection, timeout coverage (still
  spans the body read for buffered calls), and error mapping show no observable
  behavior change — the entire pre-existing regression suite passes unmodified,
  and the one new code path reachable from buffered calls (drain-on-error body
  cancel) is a no-op there because every buffered error path has already
  consumed the body.
- `requestRaw`/`requestBinary` are untouched and keep their documented
  no-resilience contract.
- **Node engines floor raised `>=20.0.0` → `>=20.3.0`.** `requestStream`
  composes the caller's `AbortSignal` with the internal timeout via
  `AbortSignal.any`, available from Node 20.3.0. Buffered paths
  (`request`/`requestRaw`/`requestBinary`) never hit it, but the declared floor
  now matches the real runtime requirement of the full surface.

## [0.14.0] — 2026-07-02

Ships as MINOR per the pre-1.0 versioning policy: additive API (`onSecurityEvent`,
`RedirectError`) plus one contained behavioral change (redirects now throw a
distinct non-retryable error instead of a retryable `NetworkError`). Driven by the
`attack-path-audit` run #19, whose detectability lens scored lowest — the SDK's
highest-value attacker indicators were the least observable. This release folds in
the two unreleased 0.13.x hardening commits (requestId sanitization, logger
routing) alongside the new observability work.

### Added

- **Structured security-event channel (`onSecurityEvent`).** A single, optional,
  discriminated-union callback that delivers the security-relevant events the SDK
  already observes — `auth_failure` (a sent credential rejected with 401),
  `redirect_rejected` (a blocked upstream redirect), `token_refresh_failed`
  (re-login rejected), and `auth_strategy_replaced` (a live credential swap via
  `setAuthStrategy`). Before this, every such event reached the embedder only as
  free-text `console.warn` or an exception to classify; there was no routable
  structured signal. The channel is **reporting, not enforcement**: the SDK sets
  no policy and takes no action — the embedder routes events to its own telemetry
  sink. Delivery is best-effort and fire-and-forget; a handler that throws is
  caught and logged, never propagated into request flow. Every event field is
  credential-safe by construction. New public types exported from the root and
  `/http`: `SecurityEvent`, `SecurityEventHandler`, `SecurityEventType`,
  `AuthType`, and the four event interfaces. (Detectability finding `d2b84bc4`;
  also resolves the observability residue of `848a10e1` and the CD-1 observability
  leg of `251a2d7c`.)
  - **`auth_failure` fires only for non-recoverable rejections.** A 401 on a
    refreshable session does not emit it — the re-login path owns that outcome
    (silent on success, `token_refresh_failed` on failure). This keeps
    `auth_failure` meaning "a credential was refused and could not be recovered"
    instead of paging on every routine session-token rotation.
  - **Async handlers are supported and isolated.** Although the handler is typed
    `(event) => void`, a returned promise is adopted and its rejection routed to a
    logged warning — so an `async` telemetry sink that throws after an `await`
    cannot surface as an unhandled rejection (which would crash the process on
    Node ≥ 15). The SDK still never awaits the handler.
- **`RedirectError` (exported, with `isRedirectError` guard).** A dedicated,
  **non-retryable** error for an upstream 3xx the SDK refuses to follow.

### Changed

- **Redirects now surface as `RedirectError`, not a retryable `NetworkError`.**
  All three `fetch()` call sites moved from `redirect: 'error'` to
  `redirect: 'manual'`; a 3xx from the configured origin is returned as an
  `opaqueredirect` and detected deterministically via `response.type` (with a 3xx
  status-range fallback for non-conforming HTTP stacks), then rejected with
  `RedirectError` and reported via `redirect_rejected`. Previously undici's
  redirect `TypeError` fell through `handleFetchError`'s `TypeError` branch into a
  retryable `NetworkError` — so a redirect (a potential MITM/misroute signal) was
  both auto-retried (pointless; hammered the redirect target) and buried among
  ordinary connection failures. The security property from 0.11.1 is preserved:
  the redirect is rejected before the request body (which can carry credentials on
  login) is replayed. Detection no longer depends on matching an undici-internal
  error string. **Migration:** code that caught redirects as `NetworkError` should
  now catch `RedirectError` (or `isRedirectError(e)`); redirects are no longer
  retried. (Finding `bdee74f9`.) The status fallback matches only true redirect
  codes (301/302/303/307/308), so a `304 Not Modified` (conditional GET / CDN
  cache hit) passes through as a normal response and never trips a false redirect.
  When `authBaseUrl` differs from `baseUrl`, a redirect on the login/refresh POST
  is reported against `authBaseUrl` (the origin actually contacted).
- **`setAuthStrategy` emits an `auth_strategy_replaced` security event.** The
  method remains an intentional, ungated trusted-caller capability (the login flow
  swaps in a session token) — its trust boundary is the process — but because the
  swap changes which credential every subsequent request carries, it is now
  observable. (Confused-deputy finding `251a2d7c`: addressed via observability +
  documentation, not gating, since gating would break the intended login flow.)

### Security

- **Reject `baseUrl`/`authBaseUrl` containing embedded user credentials**
  (`https://user:pass@host`). The SDK authenticates via `Authorization` headers,
  never via URL user-info, and a credential smuggled into the URL would leak
  through the origin-naming error and event surfaces (`RedirectError`,
  `redirect_rejected`, and the pre-existing `NetworkError` message). `validateBaseUrl`
  now fails fast with a clear message, keeping the "events are credential-safe,
  log them verbatim" guarantee unconditional. (Surfaced by the 0.14.0 security
  audit; CWE-200.)
- **Sanitize the server-controlled `requestId`.** `SdkApiError` now strips control
  characters from the `x-request-id` value at construction, closing a CRLF/ANSI
  log-injection path via `.requestId` access and `toJSON()` — the server-controlled
  sibling of `message` and `details`, which were already sanitized. (Previously
  committed on this branch, unreleased.)
- **Route credential-load anomaly warnings through the structured logger.**
  `loadStoredCredentials` anomaly warnings (world-readable file mode, malformed
  `expiresAt`, invalid field formats) now go through `createLogger` rather than raw
  `console.warn`, giving consumers a single interception surface; and a token
  **refresh failure** is promoted from `debug` to `warn` so it is visible in
  production (a refresh failure means a previously-working credential was rejected
  at re-auth). (Previously committed on this branch, unreleased.)

### Documentation

- **SCOPE.md reconciled with reality.** Corrected the supply-chain posture: the
  `provenance: true` flag is configured but **not active** (local publishing
  produces no attestation; there is no CI), and `dist/` is not version-controlled —
  both gated on standing up an OIDC publish workflow (findings `af25ed88`,
  `aa945dd5`). Documented the `--omit=dev` audit gap (finding `8050bf35`, accepted
  with rationale), the new security-event channel and its reporting-only nature
  (perimeter bullet 8), and the trusted-caller model of `setAuthStrategy` (bullet
  9). Updated the redirect bullet (6) for `manual` + `RedirectError`.

## [0.13.0] — 2026-06-16

Ships as MINOR per the pre-1.0 versioning policy: bug fixes plus two contained
behavioral changes (stricter `isApiKey`, reworded 401 messages). Surfaced by the
registry-sdk `consumer-validate` run #40 (dx-validator).

### Fixed

- **`retries: 0` now makes one attempt instead of zero.** The retry loop used the retry budget directly as the attempt count, so `retries: 0` skipped the loop body entirely — the request was never sent and callers got a contextless `Error('Request failed')`. Attempt count is now floored at 1 (`Math.max(1, …)`), so `retries: 0` means "try once, do not retry" and surfaces the real typed error (e.g. `NetworkError` with the base URL and a curl hint, or the mapped HTTP error). Positive `retries` values are unchanged.

### Changed

- **401 errors now distinguish "credentials rejected" from "no credentials."** When credentials are present but the server returns 401, the SDK preserves the server's (sanitized) reason and **appends** actionable guidance naming the credential type (`api_key` / `session`) and noting it may be expired, revoked, or invalid — e.g. `"Token expired — the provided api_key credential was rejected (401) — it may be expired, revoked, or invalid. …"`. When the server gives no reason it falls back to `"Authentication failed: …"`. The appended text is hand-crafted (no server data), so wrapping the already-sanitized base message introduces no credential-leak path. The no-credentials message is unchanged except that the broken link to the private monorepo (which 404s for external consumers) has been removed; the actionable guidance remains.
- **`isApiKey()` now enforces the minimum key length** (`MIN_API_KEY_LENGTH`, promoted to `@uluops/sdk-core/config` constants and shared with the `ApiKeyAuth` constructor). Previously it checked only the `ulr_` prefix, so values like `ulr_` or `ulr_short` passed the pre-flight check but were then rejected by the constructor as "too short." A value that passes `isApiKey` is now guaranteed to pass the constructor's length gate.

## [0.12.0] — 2026-06-14

### Added

- **Shared content-addressing hash utilities** (`@uluops/sdk-core/utils`): `computeHash`, `computePromptHash`, `verifyHash`, `verifyPromptHash`. This is now the single canonical implementation used by both the registry API (computes/stores `hash` / `prompt_hash` at publish time) and `@uluops/core` (verifies caller-pinned hashes at resolve time), so the two sides hash identically by construction. Part of the registry integrity-verification work.
  - `computeHash(yaml)` normalizes before hashing (`yaml.parse` → `yaml.stringify` with `sortMapEntries`), with a raw-bytes fallback for non-object / unparseable content; `computePromptHash(runtimeMd)` hashes rendered markdown byte-for-byte (no normalization).
  - `verifyHash` / `verifyPromptHash` are timing-safe and **return `false` (never throw) on a malformed or wrong-length expected hash** — a length check precedes `timingSafeEqual`, so a bad caller pin yields a clean refusal instead of a `RangeError`.
  - The internal `normalizeForHash` helper is deliberately **not** exported; its behavior is locked by golden fixtures rather than a public contract.

### Dependencies

- **Add `yaml` pinned exact `2.9.0`** (per the supply-chain exact-pin policy). This is the version that produced the registry's currently-stored hashes; pinning guarantees normalization parity. Golden-fixture tests built from real published definitions fail loudly if a future `yaml` bump changes normalization.

## [0.11.1] — 2026-06-01

### Security

- **Reject HTTP redirects on all requests.** All three `fetch()` call sites now set `redirect: 'error'`. `validateBaseUrl` enforces transport rules at the configured origin but cannot follow redirect chains; per WHATWG fetch, `Authorization` is stripped cross-origin but the request body is not, so a 3xx on the login POST would otherwise replay email+password to an attacker-controlled host.
- **Strip control characters from error messages.** New `stripControlChars` helper (also exported) neutralizes CR/LF/null/tab in caller-supplied identifier fragments (e.g., `NotFoundError`'s `resource`) that previously flowed unfiltered into `error.message` and enabled log spoofing in consumer loggers. `SdkApiError` base constructor wraps the incoming message; `sanitizeString` strips control chars as its first step.
- **Widen header redaction.** `SENSITIVE_KEYS` in `sanitizeForLog` now matches `x-api-key`, `set-cookie`, `proxy-authorization`, and `x-auth-token`. Anchored form retained to avoid over-redacting legitimate fields like `token_count`.
- **Add `column` to `REDACTED_DETAIL_KEYS`.** The category comment promised `table, column, constraint` coverage but the implementation listed only `table` and `constraint`. Closes the comment/code divergence in defense-in-depth scope.
- **Extend `sanitizeString` free-text redaction.** Covers URL userinfo (`https://user:pass@host` — scheme preserved, credentials redacted) and bare JWT shapes (`eyJ`-prefixed `header.payload.signature`).

### Supply chain

- **Pin all dependencies and devDependencies to exact versions.** Adopted in response to today's RedHat-class supply-chain attack pattern. A poisoned upstream release auto-propagates through caret ranges on next `npm install` even with a lockfile present (npm install re-resolves carets when the lockfile drifts or regenerates). Pinning at the manifest level closes the gap — every dependency upgrade is now an explicit reviewable commit. Policy is "until further notice" and documented in `SCOPE.md` Supply Chain Posture.
- **Exclude source maps from the published tarball.** `files` array tightened from `["dist", "LICENSE"]` to `["dist/**/*.js", "dist/**/*.d.ts", "LICENSE"]`. Source maps embed absolute developer paths via `sourceRoot` and inline source via `sourcesContent`; published Node libraries rarely need them.
- **Bump Node engines floor from `>=18.0.0` to `>=20.0.0`.** Node 18 EOL'd April 2025.

### Documentation

- **SCOPE.md gains three Security Perimeter bullets** (5, 6, 7):
  - (5) `$HOME` single-user trust boundary for `~/.uluops/credentials.json` storage — shared-host deployments MUST use env vars instead.
  - (6) Redirect rejection on all `fetch()` calls.
  - (7) Redaction operates on ASCII-canonical key names and external-exposure strings; response key authoring is trusted to the upstream API.
- **SCOPE.md Supply Chain Posture** updated with the new exact-pinning producer-side rule.

## [0.11.0] — 2026-06-01

### Breaking

- **Removed `options.schema` parameter from `request`, `requestRaw`, `get`, `post`, `patch`, `put`, `delete`.**
  The parameter accepted any object with a `.parse()` method, which created a code-execution
  primitive when the schema was supplied by an untrusted source (security audit run #16). The
  SDK no longer invokes consumer-supplied callables.

  **Migration:** parse the result yourself after the call.

  ```ts
  // Before (0.10.x)
  const user = await client.get('/me', undefined, { schema: UserSchema });

  // After (0.11.0)
  const user = UserSchema.parse(await client.get<unknown>('/me'));
  ```

- **Removed `ResponseValidationError` class and `isResponseValidationError` type guard.**
  The class was only thrown by the removed `options.schema` path. Consumers parsing
  responses themselves see `ZodError` directly (or whatever their validation library throws).

- **Removed `ERROR_CODES.RESPONSE_VALIDATION_ERROR` constant.**

- **`zod` moved from `dependencies` to `devDependencies`.** sdk-core no longer
  depends on Zod at runtime. Consumer packages (registry-sdk, registry-mcp,
  ops-sdk, core, cli) that use Zod must declare it directly. Most already do.

### Security

- **`validateBaseUrl` no longer accepts attacker DNS that resembles private IPs.**
  Pre-fix, `host.startsWith('10.')` accepted `10.attacker.com` as a "private" host and allowed
  HTTP, enabling cleartext credential transmission. Now requires `net.isIP() === 4` plus a
  numeric octet match. `0.0.0.0` is also no longer treated as loopback (it is a bind address,
  not a destination).
- **`NetworkError` ctor and `createErrorFromStatus` now sanitize wrapped messages.**
  TypeError messages from `fetch()` may contain credentials embedded in failing URLs; server
  error responses may forward credentials. Both ingress points apply `sanitizeString` so direct
  `err.message` access by logging middleware does not exfiltrate. Hand-crafted SDK error
  messages are unchanged.
- **`loadStoredCredentials` treats malformed `expiresAt` as expired.** Previously
  `new Date('garbage') <= now` evaluated to false, accepting any non-date string as
  never-expires. Now logs a warning and returns null.
- **`HttpClient` constructor validates `defaultHeaders`** against RFC 7230 `tchar` (names)
  and rejects CR/LF/NUL in values. Closes header smuggling via consumer-supplied headers.

### Changed

- `prebuild` no longer uses inline `node -e` to emit `src/config/generated-version.ts`.
  Extracted to `scripts/generate-version.mjs` so the publish-time code path is review-gated.
- `prepublishOnly` now runs `lint && test && audit --omit=dev && build`. Production-dep
  vulnerabilities block publish. Combined with `publishConfig.provenance: true`, this
  pairs producer-side gates with consumer-verifiable Sigstore attestations.
- Lockfile regenerated to align with current package version (was lagging at 0.5.1).

### Supply chain

- Added `"provenance": true` to `publishConfig`. Every published tarball will carry a
  Sigstore attestation linking it to its source commit. Consumers SHOULD run
  `npm audit signatures` in CI to verify.
- `SCOPE.md` now documents the producer-side gates and consumer-side recommendations
  (pin with `--save-exact`, run `npm ci`, avoid `--ignore-scripts`). Five downstream
  packages currently float on `^0.10.2` — switching them to exact pins closes the
  caret-propagation path that synthesis flagged.

### Dev dependencies

- `vitest` ^3.0.4 → ^4.1.8 (closes GHSA-5xrq-8626-4rwp CVSS 9.8 and 5 chained high CVEs in the
  vite/rollup/flatted/minimatch/picomatch transitive tree). `npm audit` reports zero
  vulnerabilities.

## [0.10.2] — 2026-05-25

### Fixed
- **sanitizeForDisplay** now checks sensitive key before recursing into object values — previously `{ password: { hash: 'abc' } }` would recurse and expose contents instead of redacting
- **toJSON()** applies `sanitizeString` to error message field — closes the last unsanitized path in error serialization
- **validateBaseUrl** IPv6 loopback: `[::1]` is now correctly recognized (URL.hostname returns brackets)

### Added
- 19 security-focused tests: toJSON sanitization, validateBaseUrl (HTTPS enforcement, loopback/private ranges), 401 mutation guard
- `SCOPE.md` — package scope, security perimeter, non-goals, downstream SDK boundary
- `docs/adr-001-sanitization-architecture.md` — threat model for three-layer sanitization
- Design comments on CWE-316 JS runtime limitation, SSRF scope, REDACTED_DETAIL_KEYS rationale

## [0.10.1] — 2026-05-21

### Fixed
- Suppress dotenv v17 `Missing .env` tip noise in `loadEnvFiles`
- Surface API validation `errors` array in `SdkApiError.details`

## [0.10.0] — 2026-05-20

### Fixed
- Resolve 3 security findings from Socrates/Explorer composition analysis
- Modernize `REDACTED_DETAIL_KEYS` from frozen v0.1.0 MySQL-only list

## [0.9.0] — 2026-05-18

### Added
- `onRetry` callback: fires before each retry with attempt number, error, and backoff delay

## [0.8.0] — 2026-05-18

### Added
- `NetworkError.isRetryable()` returns `true` — network errors are transient by nature
- `onRateLimitApproaching` callback: fires when remaining/limit drops below threshold

## [0.7.0] — 2026-05-15

### Added
- Enriched `UnauthorizedError` when token refresh unavailable — includes CWE-316 context

## [0.6.0] — 2026-05-11

### Added
- `sanitizeString()` — string-level credential redaction for error messages and log output

## [0.5.8] — 2026-05-05

### Fixed
- Accept opaque (non-JWT) session tokens in `JwtSessionAuth`

## [0.5.7] — 2026-04-30

### Fixed
- Improved credential exhaustion diagnostics
- Document `requestRaw` / `requestBinary` resilience bypass

## [0.5.5] — 2026-04-28

### Fixed
- Sanitize credential file warning messages to prevent path/content leakage

## [0.5.4] — 2026-04-28

### Fixed
- Sync `SDK_CORE_VERSION` constant with package.json
- Restore private network HTTP exemption for VPC connectivity

## [0.5.3] — 2026-04-27

### Fixed
- Move credential clear to `finally` block in `JwtSessionAuth.login()`

## [0.4.0] — 2026-04-20

### Added
- HTTPS enforcement on `baseUrl` for non-loopback targets
- CWE-316: clear plaintext password from memory after login

### Fixed
- `handleFetchError` returns `NetworkError` instead of `UnauthorizedError` for `TypeError`

## [0.1.3] — 2026-03-28

### Changed
- Upgrade zod from v3 to v4

## [0.1.1] — 2026-03-15

### Added
- `getAuthBaseUrl()` getter on `HttpClient`
- `skipAuth` option for unauthenticated requests
- `retryMutations` on `post()` method signature

### Fixed
- Prevent `NotFoundError` from duplicating "not found" in message

## [0.1.0] — 2026-03-10

### Added
- Initial release — extracted shared infrastructure from `@uluops/ops-sdk` and `@uluops/registry-sdk`
- `HttpClient` with retry, backoff, rate limit tracking, and response envelope parsing
- `AuthStrategy` interface with `ApiKeyAuth` and `JwtSessionAuth` implementations
- `SdkApiError` hierarchy with typed errors for all HTTP status codes
- Configuration loaders for env vars, `.env` files, and `~/.uluops/credentials.json`
- `sanitizeForDisplay`, `sanitizeForLog` — object-level credential redaction
- Utility functions: `sleep`, `retry`, `isUuid`, `truncate`, `parseRateLimitHeaders`
