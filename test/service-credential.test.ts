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
import { sanitizeString, sanitizeForLog, sanitizeForDisplay } from '../src/utils/sanitize.js';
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
  it('builds the bearer header', () => {
    expect(new ServiceCredentialAuth(SVC).getAuthorizationHeader()).toBe(`Bearer ${SVC}`);
  });

  it('reports its type as service_credential and is authenticated', () => {
    const auth = new ServiceCredentialAuth(SVC);
    expect(auth.getType()).toBe('service_credential');
    expect(auth.isAuthenticated()).toBe(true);
  });

  it('never refreshes', async () => {
    const auth = new ServiceCredentialAuth(SVC);
    expect(auth.canRefresh()).toBe(false);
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

  it('NC: a non-string serviceCredential (JS caller) is a ClientRefusedError, not a TypeError', () => {
    expect(() => new ServiceCredentialAuth(12345 as unknown as string)).toThrow(ClientRefusedError);
  });

  it('the object sanitizers redact the new credential keys', () => {
    const obj = { serviceCredential: SVC, service_credential: SVC, accessToken: UAT, 'X-Ulu-Access-Token': UAT, other: 'kept' };
    for (const out of [JSON.stringify(sanitizeForLog(obj)), JSON.stringify(sanitizeForDisplay(obj))]) {
      expect(out).not.toContain(SVC);
      expect(out).not.toContain(UAT);
      expect(out).toContain('kept'); // control: the sanitizer returned the object, not a blanket redaction
    }
  });

  it('accepts the shortest body it promises (16 chars), and that value is redacted', () => {
    const shortest = 'ulsvc_' + 'A-_b'.repeat(4);
    expect(() => new ServiceCredentialAuth(shortest)).not.toThrow();
    expect(sanitizeString(`saw ${shortest} here`)).not.toContain(shortest);
  });

  it('NC: ApiKeyAuth refuses a ulsvc_ value', () => {
    expect(() => new ApiKeyAuth(SVC)).toThrow(ClientRefusedError);
  });

  it('NC: createAuthStrategy({apiKey: ulsvc_}) refuses it rather than inferring a service credential', () => {
    expect(() => createAuthStrategy({ apiKey: SVC })).toThrow(ClientRefusedError);
  });

  it('is chosen only by the explicit field', () => {
    expect(createAuthStrategy({ serviceCredential: SVC })).toBeInstanceOf(ServiceCredentialAuth);
    expect(createAuthStrategy({ apiKey: TEST_API_KEY })).toBeInstanceOf(ApiKeyAuth);
  });

  const conflicts: Array<[string, Record<string, string>]> = [
    ['apiKey', { apiKey: TEST_API_KEY }],
    ['sessionToken', { sessionToken: TEST_JWT }],
    ['email and password', { email: 'a@b.com', password: 'pw' }],
    ['email alone', { email: 'a@b.com' }],
    ['password alone', { password: 'pw' }],
    ['an empty apiKey', { apiKey: '' }],
    ['an empty password', { password: '' }],
  ];

  it.each(conflicts)('NC: createAuthStrategy with serviceCredential and %s throws instead of picking one', (_l, extra) => {
    expect(() => createAuthStrategy({ serviceCredential: SVC, ...extra })).toThrow(/cannot be combined/);
  });

  it.each(conflicts)('NC: HttpClient with serviceCredential and %s throws instead of picking one', (_l, extra) => {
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

  // requestRaw and requestBinary take no skipAuth option (their public options are params and
  // headers only), so executeFetch's skipAuth guard is unreachable from outside; only these two
  // methods can skip auth.
  const skipAuthMethods: Array<[string, (c: HttpClient, skip: boolean) => Promise<unknown>]> = [
    ['request', (c, skip) => c.request('GET', '/public', undefined, skip ? { skipAuth: true } : undefined)],
    ['requestStream', (c, skip) => c.requestStream('GET', '/public', skip ? { skipAuth: true } : undefined)],
  ];

  it.each(skipAuthMethods)('%s with skipAuth drops the access token with the bearer', async (_n, call) => {
    const client = makeClient();
    const r = recorder();
    await call(client, false);
    await call(client, true);
    expect(r.sent).toHaveLength(2);
    // control: the same client sends the token when auth is not skipped
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT);
    expect(r.sent[1]!.headers).not.toHaveProperty('authorization');
    expect(r.sent[1]!.headers).not.toHaveProperty('x-ulu-access-token');
    r.done();
  });

  it('the auth FetchClient (login/refresh path) carries neither the bearer nor the access token', async () => {
    const client = makeClient();
    const r = recorder();
    await client.get('/t');
    await client.createFetchClient().post('/auth/login', {});
    expect(r.sent).toHaveLength(2);
    // control: the ordinary request carried both
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT);
    expect(r.sent[1]!.path).toBe(apiPath('/auth/login'));
    expect(r.sent[1]!.headers).not.toHaveProperty('authorization');
    expect(r.sent[1]!.headers).not.toHaveProperty('x-ulu-access-token');
    r.done();
  });

  it('every retry attempt carries the bearer and the access token', async () => {
    const seen: Array<Record<string, unknown>> = [];
    let n = 0;
    nock(TEST_BASE_URL).persist().get(apiPath('/flaky')).reply(function () {
      seen.push(this.req.headers as Record<string, unknown>);
      n++;
      return n === 1 ? [503, { error: { message: 'busy' } }] : [200, { data: 'ok' }];
    });
    await makeClient({ retries: 2 }).get('/flaky');
    nock.cleanAll();
    expect(seen).toHaveLength(2);
    for (const h of seen) {
      expect(h['authorization']).toBe(`Bearer ${SVC}`);
      expect(h['x-ulu-access-token']).toBe(UAT);
    }
  });

  it('swapping back to the ORIGINAL strategy instance resumes the access token, and the swaps are reported', async () => {
    const events: SecurityEvent[] = [];
    const client = makeClient({ onSecurityEvent: (e) => events.push(e) });
    const original = client.getAuthStrategy()!;
    client.setAuthStrategy(new ApiKeyAuth(TEST_API_KEY));
    client.setAuthStrategy(original);
    const r = recorder();
    await client.get('/t');
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT);
    expect(events.filter((e) => e.type === 'auth_strategy_replaced').map((e) => [
      (e as { previousType: string }).previousType, (e as { newType: string }).newType,
    ])).toEqual([['service_credential', 'api_key'], ['api_key', 'service_credential']]);
    r.done();
  });

  it.each([
    ['a different ServiceCredentialAuth', () => new ServiceCredentialAuth('ulsvc_other-service_cred_0123456789')],
    ['a custom strategy reporting service_credential', () => ({
      getAuthorizationHeader: () => 'Bearer custom', canRefresh: () => false, refresh: async () => {},
      isAuthenticated: () => true, getType: () => 'service_credential' as const,
    })],
  ])('the access token does not ride beside %s', async (_l, make) => {
    const client = makeClient();
    const r = recorder();
    await client.get('/t');
    client.setAuthStrategy(make());
    await client.get('/t');
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(UAT); // control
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

  // `logins` stays 0 for the real class whatever canRefresh returns, since it holds no FetchClient;
  // what catches a refreshing mutant here is the events list (refresh() throws and emits
  // token_refresh_failed) and apiCalls. The NC below proves the probe can see a refresh.
  it.each(methods)('%s: a 401 surfaces as UnauthorizedError with no refresh attempt, and emits auth_failure', async (_n, call) => {
    const events: SecurityEvent[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = makeClient({ retries: 3, onSecurityEvent: (e) => events.push(e) });
    let apiCalls = 0;
    nock(TEST_BASE_URL).persist().get(apiPath('/p')).reply(() => { apiCalls++; return [401, { error: { message: 'revoked' } }]; });
    const err = await call(client, '/p').catch((e: unknown) => e);
    nock.cleanAll();
    const logged = JSON.stringify(warn.mock.calls);
    warn.mockRestore();
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(apiCalls).toBe(1);
    expect(events.map((e) => e.type)).toEqual(['auth_failure']);
    expect(events[0]).toMatchObject({ authType: 'service_credential', accessTokenSent: true, statusCode: 401 });
    // the 401 may be the user's token, so neither message blames the service credential alone
    expect(events[0]!.message).toContain('service credential or delegated access token');
    if (_n === 'request' || _n === 'requestStream') {
      expect((err as Error).message).toContain('service credential or delegated access token');
    }
    for (const secret of [SVC, UAT]) {
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(String((err as Error).message)).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
  });

  it('with the service credential alone, a 401 names the service credential and has no accessTokenSent', async () => {
    const events: SecurityEvent[] = [];
    const client = makeClient({ accessToken: undefined, onSecurityEvent: (e) => events.push(e) });
    const r = await probe401(client);
    expect((r.err as Error).message).toContain('service_credential credential was rejected');
    expect(events[0]).toMatchObject({ authType: 'service_credential' });
    expect(events[0]).not.toHaveProperty('accessTokenSent');
  });

  it('a 401 through client.get makes no re-login', async () => {
    const r = await probe401(makeClient({ retries: 3 }));
    expect(r.err).toBeInstanceOf(UnauthorizedError);
    expect(r.apiCalls).toBe(1);
    expect(r.logins).toBe(0);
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
  it('accepts the shortest accessToken it promises (16-char body), and that value is redacted', async () => {
    const shortest = 'uloa_' + 'A-_b'.repeat(4);
    const r = recorder();
    await makeClient({ accessToken: shortest }).get('/t');
    expect(r.sent[0]!.headers['x-ulu-access-token']).toBe(shortest);
    r.done();
    expect(sanitizeString(`saw ${shortest} here`)).not.toContain(shortest);
  });

  it('NC: a non-string accessToken (JS caller) is refused', () => {
    expect(() => makeClient({ accessToken: 12345 as unknown as string })).toThrow(ClientRefusedError);
  });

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
