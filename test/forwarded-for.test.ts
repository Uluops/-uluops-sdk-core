/**
 * mcp-uluops-ai P1a-0-1 and P1a-0-3: the `forwardedFor` field, the refusal of a caller-supplied
 * X-Forwarded-For on every fetch path, the dot-segment path check, and bare-token redaction.
 * Reworked after review run #6 (-uluops-sdk-core): a real no-send check, per-method coverage,
 * the URL-parser bypasses, query/fragment handling and exact redaction output.
 */
import nock from 'nock';
import { HttpClient } from '../src/http/http-client.js';
import { ValidationError } from '../src/errors/errors.js';
import { sanitizeString } from '../src/utils/sanitize.js';
import { TEST_BASE_URL, TEST_BASE_PATH, TEST_FULL_URL, TEST_API_KEY } from './setup.js';

function makeClient(overrides: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  return new HttpClient({
    baseUrl: TEST_FULL_URL,
    sdkName: '@uluops/sdk-core',
    sdkVersion: '0.1.0',
    loggerPrefix: '[test]',
    apiKey: TEST_API_KEY,
    retries: 1,
    ...overrides,
  });
}
const apiPath = (e: string) => `${TEST_BASE_PATH}${e}`;

/**
 * Answers any GET or POST and records every request that reaches the server. `sent` stays empty
 * only if nothing was sent; the control test below shows it fills when something is.
 */
function recorder() {
  const sent: string[] = [];
  const scope = nock(TEST_BASE_URL).persist()
    .get(/.*/).reply(200, { data: 'sent' })
    .post(/.*/).reply(200, { data: 'sent' });
  scope.on('request', (req: { path: string }) => sent.push(req.path));
  return { sent, done: () => nock.cleanAll() };
}

/** The four fetch paths, parameterised by endpoint and per-request headers. */
const methods: Array<[string, (c: HttpClient, endpoint: string, headers?: Record<string, string>) => Promise<unknown>]> = [
  ['request', (c, e, h) => c.request('GET', e, undefined, h ? { headers: h } : undefined)],
  ['requestRaw', (c, e, h) => c.requestRaw('GET', e, undefined, h ? { headers: h } : undefined)],
  ['requestBinary', (c, e, h) => c.requestBinary('GET', e, h ? { headers: h } : undefined)],
  ['requestStream', (c, e, h) => c.requestStream('GET', e, h ? { headers: h } : undefined)],
];

describe('the no-send recorder', () => {
  it('control: records a request that is sent', async () => {
    const r = recorder();
    await makeClient().get('/t');
    expect(r.sent).toEqual([apiPath('/t')]);
    r.done();
  });
});

describe('forwardedFor (P1a-0-1)', () => {
  it.each(methods)('%s sends the configured address as X-Forwarded-For', async (_name, call) => {
    const scope = nock(TEST_BASE_URL).get(apiPath('/t')).matchHeader('x-forwarded-for', '203.0.113.9').reply(200, { data: 'ok' });
    await call(makeClient({ forwardedFor: '203.0.113.9' }), '/t');
    expect(scope.isDone()).toBe(true);
  });

  it('sends no X-Forwarded-For without the field', async () => {
    const scope = nock(TEST_BASE_URL, { badheaders: ['x-forwarded-for'] }).get(apiPath('/t')).reply(200, { data: 'ok' });
    await makeClient().get('/t');
    expect(scope.isDone()).toBe(true);
  });

  it.each(['2001:db8::1', '::ffff:1.2.3.4', 'not-an-ip', '203.0.113.9, 10.0.0.1', '', '256.1.1.1', '010.1.1.1', ' 1.2.3.4', '1.2.3.4\n'])(
    'refuses %j at construction with a ValidationError', (v) => {
      expect(() => makeClient({ forwardedFor: v })).toThrow(ValidationError);
      expect(() => makeClient({ forwardedFor: v })).toThrow('Invalid forwardedFor: must be a dotted-quad IPv4 address');
    },
  );

  it.each(['X-Forwarded-For', 'x-forwarded-for', 'X-FORWARDED-FOR', 'x-Forwarded-FOR'])('refuses %s in defaultHeaders', (name) => {
    expect(() => makeClient({ defaultHeaders: { [name]: '198.51.100.7' } })).toThrow(ValidationError);
  });

  describe.each(['x-forwarded-for', 'X-Forwarded-For', 'X-FORWARDED-FOR'])('per-request header spelled %s', (spelling) => {
    it.each(methods)('%s refuses it and sends nothing', async (_name, call) => {
      const r = recorder();
      await expect(call(makeClient({ forwardedFor: '203.0.113.9' }), '/t', { [spelling]: '198.51.100.7' }))
        .rejects.toBeInstanceOf(ValidationError);
      expect(r.sent).toEqual([]);
      r.done();
    });
  });
});

describe('dot-segment path arguments (P1a-0-1, R4-L13)', () => {
  const refused: Array<[string, string]> = [
    ['..', `/definitions/agent/${encodeURIComponent('..')}`],
    ['.', `/definitions/agent/${encodeURIComponent('.')}`],
    ['%2e%2e', '/definitions/agent/%2e%2e'],
    ['%2E%2E', '/definitions/agent/%2E%2E/x'],
    ['a/..', `/definitions/agent/${encodeURIComponent('a/..')}`],
    ['../admin', `/projects/${encodeURIComponent('../admin')}/runs`],
    ['..\\x (raw backslash)', '/definitions/..\\x'],
    ['..%5Cx', '/definitions/..%5Cx'],
    // The URL parser strips tab/newline anywhere and space at the ends before it resolves dots.
    ['.<tab>.', '/defs/.\t.'],
    ['.<newline>./x', '/defs/.\n./x'],
    ['".. " (trailing space)', '/defs/.. '],
    ['a\\b (raw backslash becomes a slash)', '/defs/a\\b'],
    // Malformed escapes fail closed rather than skipping the encoded-slash rule.
    ['x%2F..%2F%ZZ', '/defs/x%2F..%2F%ZZ'],
  ];
  describe.each(methods)('%s', (_name, call) => {
    it.each(refused)('refuses %s before anything is sent', async (_arg, endpoint) => {
      const r = recorder();
      await expect(call(makeClient(), endpoint)).rejects.toBeInstanceOf(ValidationError);
      expect(r.sent).toEqual([]);
      r.done();
    });
  });

  it.each(['v1.2.0', '...', '.hidden', 'a..b', 'name.v2', 'a\\b', '.. '])('allows an encoded argument of %j', async (arg) => {
    const endpoint = `/definitions/agent/${encodeURIComponent(arg)}`;
    const scope = nock(TEST_BASE_URL).get(apiPath(endpoint)).reply(200, { data: 'ok' });
    await makeClient().get(endpoint);
    expect(scope.isDone()).toBe(true);
  });

  it.each([
    ['?q=..', { q: '..' }],
    ['?next=/..', { next: '/..' }],
    ['?p=a/../b', { p: 'a/../b' }],
  ])('ignores dot segments in the query string (%s)', async (qs, query) => {
    const scope = nock(TEST_BASE_URL).get(apiPath('/search')).query(query).reply(200, { data: 'ok' });
    await makeClient().get(`/search${qs}`);
    expect(scope.isDone()).toBe(true);
  });

  it('ignores dot segments in a fragment', async () => {
    const scope = nock(TEST_BASE_URL).get(apiPath('/search')).reply(200, { data: 'ok' });
    await makeClient().get('/search#/../admin');
    expect(scope.isDone()).toBe(true);
  });
});

describe('bare-token redaction (P1a-0-3)', () => {
  // base64url bodies, each with '-' or '_' inside the first 20 characters.
  const tokens = {
    ulr: 'ulr_Ab3-dEf_GhIjKlMnOpQrStUvWxYz0123',
    uloa: 'uloa_Ab3-dEf_GhIjKlMnOpQrStUvWxYz0123',
    ulor: 'ulor_Ab3dEfGhIjKlMnOpQrStUvWxYz0123',
    ulsvc: 'ulsvc_Ab3dEfGhIj_KlMnOpQrStUvWxYz0123',
  };
  it.each(Object.entries(tokens))('redacts a bare %s_ token whole', (_p, tok) => {
    expect(sanitizeString(`request failed for ${tok} at upstream`)).toBe('request failed for [REDACTED] at upstream');
  });

  it('redacts the shortest key ApiKeyAuth accepts (MIN_API_KEY_LENGTH 20 = prefix + 16)', () => {
    const shortest = 'ulr_Ab3-dEf_GhIjKlMn';
    expect(shortest).toHaveLength(20);
    expect(sanitizeString(`bad ${shortest} key`)).toBe('bad [REDACTED] key');
  });

  it('still redacts the alphanumeric ulr_ form', () => {
    expect(sanitizeString('key ulr_abcdefghijklmnopqrstuvwxyz end')).toBe('key [REDACTED] end');
  });
  it('still redacts a Bearer token', () => {
    expect(sanitizeString('x Bearer abc.def-ghi end')).toBe('x [REDACTED] end');
  });
  it('still redacts an authorization header, scheme and credential', () => {
    expect(sanitizeString('authorization: Basic Zm9vOmJhcg== end')).toBe('[REDACTED] end');
  });
  it('still redacts a token= assignment', () => {
    expect(sanitizeString('token=s3cr3tvalue end')).toBe('[REDACTED] end');
  });
});
