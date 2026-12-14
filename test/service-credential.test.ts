/**
 * mcp-uluops-ai P1a-1: `ServiceCredentialAuth`, selected only by the explicit `serviceCredential`
 * field, never refreshed; and the `accessToken` field that sends `X-Ulu-Access-Token` beside it
 * (spec §6.2: a caller-supplied `X-Ulu-Access-Token` is refused below `request()`, as
 * `X-Forwarded-For` is).
 *
 * Every negative control on the checklist row is here: `ApiKeyAuth` refuses `ulsvc_`,
 * `ServiceCredentialAuth` refuses `ulr_`, combining credentials throws, and a variant whose
 * `canRefresh()` returns true is caught by the same 401 probe the real class passes.
 */
import nock from 'nock';
import { HttpClient } from '../src/http/http-client.js';
import { ApiKeyAuth, ServiceCredentialAuth, createAuthStrategy } from '../src/http/auth-strategy.js';
import { ClientRefusedError, UnauthorizedError } from '../src/errors/errors.js';
import type { SecurityEvent } from '../src/http/security-events.js';
import { sanitizeString } from '../src/utils/sanitize.js';
import { TEST_BASE_URL, TEST_BASE_PATH, TEST_FULL_URL, TEST_API_KEY, TEST_JWT } from './setup.js';

// Test values, not credentials. Bodies are base64url, as platform generates them.
const SVC = 'ulsvc_test-service_cred_0123456789';
const UAT = 'uloa_test-access_tok_0123456789';

function makeClient(overrides: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  return new HttpClient({
    baseUrl: TEST_FULL_URL,
    sdkName: '@uluops/sdk-core',
    sdkVersion: '0.1.0',
    loggerPrefix: '[test]',
    serviceCredential: SVC,
    accessToken: UAT,
    retries: 1,
    ...overrides,
  });
}
const apiPath = (e: string) => `${TEST_BASE_PATH}${e}`;

/** Records every request that reaches the server, with its headers. */
function recorder() {
  const sent: Array<{ path: string; headers: Record<string, unknown> }> = [];
  const scope = nock(TEST_BASE_URL).persist()
    .get(/.*/).reply(200, { data: 'sent' })
    .post(/.*/).reply(200, { data: 'sent' });
  scope.on('request', (req: { path: string; headers: Record<string, unknown> }) =>
    sent.push({ path: req.path, headers: req.headers }));
  return { sent, done: () => nock.cleanAll() };
}

const methods: Array<[string, (c: HttpClient, e: string, h?: Record<string, string>) => Promise<unknown>]> = [
  ['request', (c, e, h) => c.request('GET', e, undefined, h ? { headers: h } : undefined)],
  ['requestRaw', (c, e, h) => c.requestRaw('GET', e, undefined, h ? { headers: h } : undefined)],
  ['requestBinary', (c, e, h) => c.requestBinary('GET', e, h ? { headers: h } : undefined)],
  ['requestStream', (c, e, h) => c.requestStream('GET', e, h ? { headers: h } : undefined)],
];

/**
 * The 401 probe: one GET answered 401, with a login route armed to record any re-login. Returns
 * how many requests reached the API and how many re-logins and refresh() calls happened. Used on the real class and on the canRefresh-true variant, so the variant's
 * failure is the proof that the probe can see a refresh.
 */
async function probe401(client: HttpClient, refreshSpy?: { calls: number }) {
  let apiCalls = 0;
  let logins = 0;
  nock(TEST_BASE_URL).persist().get(apiPath('/p')).reply(() => { apiCalls++; return [401, { error: { message: 'revoked' } }]; });
  nock(TEST_BASE_URL).persist().post(apiPath('/auth/login')).reply(() => { logins++; return [200, { data: { sessionToken: 'x' } }]; });
  const err = await client.get('/p').catch((e: unknown) => e);
  nock.cleanAll();
  return { err, apiCalls, logins, refreshes: refreshSpy?.calls ?? 0 };
}

describe('ServiceCredentialAuth (P1a-1)', () => {
  it('builds the bearer header, is a service_credential, and never refreshes', async () => {
    const auth = new ServiceCredentialAuth(SVC);
    expect(auth.getAuthorizationHeader()).toBe(`Bearer ${SVC}`);
    expect(auth.getType()).toBe('service_credential');
    expect(auth.canRefresh()).toBe(false);
    expect(auth.isAuthenticated()).toBe(true);
    await expect(auth.refresh()).rejects.toThrow('cannot be refreshed');
  });

  it.each([
    ['empty', ''],
    ['an API key (ulr_)', TEST_API_KEY],
    ['a delegated access token (uloa_)', UAT],
    ['too short a body (15 chars)', 'ulsvc_' + 'a'.repeat(15)],
    ['invalid characters', 'ulsvc_abc!def@ghi#jkl$mno'],
  ])('NC: refuses %s', (_label, value) => {
    expect(() => new ServiceCredentialAuth(value)).toThrow(ClientRefusedError);
  });

  it('accepts the shortest body it promises (16 chars), and that value is redacted', () => {
    const shortest = 'ulsvc_' + 'A-_b'.repeat(4);
    expect(() => new ServiceCredentialAuth(shortest)).not.toThrow();
    expect(sanitizeString(`saw ${shortest} here`)).not.toContain(shortest);
  });

  it('NC: ApiKeyAuth refuses a ulsvc_ value, directly and through createAuthStrategy({apiKey})', () => {
    expect(() => new ApiKeyAuth(SVC)).toThrow(ClientRefusedError);
    expect(() => createAuthStrategy({ apiKey: SVC })).toThrow(ClientRefusedError);
  });

  it('is chosen only by the explicit field', () => {
    expect(createAuthStrategy({ serviceCredential: SVC })).toBeInstanceOf(ServiceCredentialAuth);
    expect(createAuthStrategy({ apiKey: TEST_API_KEY })).toBeInstanceOf(ApiKeyAuth);
  });

  it.each([
    ['apiKey', { apiKey: TEST_API_KEY }],
    ['sessionToken', { sessionToken: TEST_JWT }],
    ['email and password', { email: 'a@b.com', password: 'pw' }],
    ['email alone', { email: 'a@b.com' }],
  ])('NC: serviceCredential combined with %s throws instead of picking one', (_label, extra) => {
    expect(() => createAuthStrategy({ serviceCredential: SVC, ...extra })).toThrow(/cannot be combined/);
    expect(() => makeClient({ accessToken: undefined, ...extra })).toThrow(/cannot be combined/);
  });
});

describe('HttpClient with a service credential (P1a-1)', () => {
  it.each(methods)('%s sends Authorization: Bearer ulsvc_… and X-Ulu-Access-Token', async (_n, call) => {
    const r = recorder();
    await call(makeClient(), '/t');
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.headers['authorization']).toBe(`Bearer ${SVC}`);
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT);
    r.done();
  });

  it('serviceCredential alone (the service-check shape) sends no X-Ulu-Access-Token', async () => {
    const r = recorder();
    await makeClient({ accessToken: undefined }).get('/auth/service-check');
    expect(r.sent[0]!.headers['authorization']).toBe(`Bearer ${SVC}`);
    expect(r.sent[0]!.headers).not.toHaveProperty('x-ulu-access-token');
    r.done();
  });

  it('skipAuth drops the access token with the bearer', async () => {
    const client = makeClient();
    const r = recorder();
    await client.post('/public', {});
    await client.post('/public', {}, { skipAuth: true });
    expect(r.sent).toHaveLength(2);
    // control: the same client sends the token when auth is not skipped
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT);
    expect(r.sent[1]!.headers).not.toHaveProperty('authorization');
    expect(r.sent[1]!.headers).not.toHaveProperty('x-ulu-access-token');
    r.done();
  });

  it('after setAuthStrategy to an API key, the access token is no longer sent', async () => {
    const client = makeClient();
    const r = recorder();
    await client.get('/t');
    client.setAuthStrategy(new ApiKeyAuth(TEST_API_KEY));
    await client.get('/t');
    expect(r.sent).toHaveLength(2);
    // control: before the swap the token was sent
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT);
    expect(r.sent[1]!.headers['authorization']).toBe(`Bearer ${TEST_API_KEY}`);
    expect(r.sent[1]!.headers).not.toHaveProperty('x-ulu-access-token');
    r.done();
  });

  it('an empty serviceCredential is refused, not read as "no credentials"', () => {
    expect(() => makeClient({ serviceCredential: '', accessToken: undefined })).toThrow(ClientRefusedError);
  });

  it('a 401 surfaces as UnauthorizedError with no refresh attempt, and emits auth_failure', async () => {
    const events: SecurityEvent[] = [];
    const client = makeClient({ retries: 3, onSecurityEvent: (e) => events.push(e) });
    const r = await probe401(client);
    expect(r.err).toBeInstanceOf(UnauthorizedError);
    expect(r.apiCalls).toBe(1);
    expect(r.logins).toBe(0);
    expect(events.map((e) => e.type)).toEqual(['auth_failure']);
    expect(events[0]).toMatchObject({ authType: 'service_credential', statusCode: 401 });
    expect(JSON.stringify(events)).not.toContain(SVC);
    expect(String((r.err as Error).message)).not.toContain(SVC);
  });

  it('NC: a variant whose canRefresh() returns true attempts a re-login on 401, and the probe sees it', async () => {
    const spy = { calls: 0 };
    class RefreshingVariant extends ServiceCredentialAuth {
      override canRefresh(): boolean { return true; }
      override async refresh(): Promise<void> { spy.calls++; }
    }
    const client = makeClient({ retries: 3 });
    client.setAuthStrategy(new RefreshingVariant(SVC));
    const r = await probe401(client, spy);
    expect(r.err).toBeInstanceOf(UnauthorizedError);
    expect(r.refreshes).toBe(1);
    expect(r.apiCalls).toBe(2);
  });
});

describe('accessToken (P1a-1, spec §6.2)', () => {
  it('NC: accessToken without serviceCredential throws', () => {
    expect(() => makeClient({ serviceCredential: undefined, apiKey: TEST_API_KEY })).toThrow(/requires serviceCredential/);
  });

  it.each([
    ['empty', ''],
    ['a refresh token (ulor_)', 'ulor_test-refresh_tok_0123456789'],
    ['the service credential', SVC],
    ['too short a body', 'uloa_' + 'a'.repeat(15)],
    ['whitespace', `${UAT} `],
  ])('NC: refuses %s, without echoing it', (_label, value) => {
    let caught: unknown;
    try { makeClient({ accessToken: value }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ClientRefusedError);
    if (value) expect((caught as Error).message).not.toContain(value);
  });

  it.each(['X-Ulu-Access-Token', 'x-ulu-access-token', 'X-ULU-ACCESS-TOKEN'])(
    'NC: %s in defaultHeaders throws at construction',
    (name) => {
      expect(() => makeClient({ defaultHeaders: { [name]: UAT } })).toThrow(/use the client's accessToken option/);
      expect(() => makeClient({ serviceCredential: undefined, accessToken: undefined, apiKey: TEST_API_KEY, defaultHeaders: { [name]: UAT } }))
        .toThrow(ClientRefusedError);
    },
  );

  describe.each(methods)('%s', (_n, call) => {
    it.each(['X-Ulu-Access-Token', 'x-ulu-access-token', 'x-Ulu-ACCESS-token'])(
      'NC: a per-request %s is refused and nothing is sent',
      async (name) => {
        const r = recorder();
        await expect(call(makeClient(), '/t', { [name]: 'uloa_smuggled_0123456789abcdef' })).rejects.toThrow(ClientRefusedError);
        expect(r.sent).toEqual([]);
        r.done();
      },
    );
  });
});
