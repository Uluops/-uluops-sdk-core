/**
 * mcp-uluops-ai P1a-0-1 and P1a-0-3: the `forwardedFor` field, the refusal of a caller-supplied
 * X-Forwarded-For on every fetch path, the dot-segment path check, and bare-token redaction.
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

/** A scope that answers anything; `isDone()` false proves nothing was sent. */
function anyRequest() {
  return nock(TEST_BASE_URL).get(/.*/).reply(200, { data: 'sent' }).post(/.*/).reply(200, { data: 'sent' });
}

describe('forwardedFor (P1a-0-1)', () => {
  it('sends the configured address as X-Forwarded-For', async () => {
    const scope = nock(TEST_BASE_URL).get(apiPath('/t')).matchHeader('x-forwarded-for', '203.0.113.9').reply(200, { data: 'ok' });
    await makeClient({ forwardedFor: '203.0.113.9' }).get('/t');
    expect(scope.isDone()).toBe(true);
  });

  it('sends no X-Forwarded-For without the field', async () => {
    const scope = nock(TEST_BASE_URL, { badheaders: ['x-forwarded-for'] }).get(apiPath('/t')).reply(200, { data: 'ok' });
    await makeClient().get('/t');
    expect(scope.isDone()).toBe(true);
  });

  it.each(['2001:db8::1', 'not-an-ip', '203.0.113.9, 10.0.0.1', '', '256.1.1.1'])('refuses %j at construction', (v) => {
    expect(() => makeClient({ forwardedFor: v })).toThrow(/forwardedFor/);
  });

  it.each(['X-Forwarded-For', 'x-forwarded-for', 'X-FORWARDED-FOR'])('refuses %s in defaultHeaders', (name) => {
    expect(() => makeClient({ defaultHeaders: { [name]: '198.51.100.7' } })).toThrow(ValidationError);
  });

  const smuggled = { 'x-forwarded-for': '198.51.100.7' };
  const paths: Array<[string, (c: HttpClient) => Promise<unknown>]> = [
    ['request', (c) => c.request('GET', '/t', undefined, { headers: smuggled })],
    ['requestRaw', (c) => c.requestRaw('GET', '/t', undefined, { headers: smuggled })],
    ['requestBinary', (c) => c.requestBinary('GET', '/t', { headers: smuggled })],
    ['requestStream', (c) => c.requestStream('GET', '/t', { headers: { 'X-Forwarded-For': '198.51.100.7' } })],
  ];
  it.each(paths)('%s refuses a per-request X-Forwarded-For before sending', async (_name, call) => {
    const scope = anyRequest();
    await expect(call(makeClient({ forwardedFor: '203.0.113.9' }))).rejects.toBeInstanceOf(ValidationError);
    expect(scope.isDone()).toBe(false);
  });
});

describe('dot-segment path arguments (P1a-0-1, R4-L13)', () => {
  it.each([
    ['..', `/definitions/agent/${encodeURIComponent('..')}`],
    ['.', `/definitions/agent/${encodeURIComponent('.')}`],
    ['%2e%2e', '/definitions/agent/%2e%2e'],
    ['%2E%2E', '/definitions/agent/%2E%2E/x'],
    ['a/..', `/definitions/agent/${encodeURIComponent('a/..')}`],
    ['../admin', `/projects/${encodeURIComponent('../admin')}/runs`],
  ])('refuses an argument of %j before a request is built', async (_arg, endpoint) => {
    const scope = anyRequest();
    await expect(makeClient().get(endpoint)).rejects.toBeInstanceOf(ValidationError);
    await expect(makeClient().requestRaw('GET', endpoint)).rejects.toBeInstanceOf(ValidationError);
    expect(scope.isDone()).toBe(false);
  });

  it.each(['v1.2.0', '...', '.hidden', 'a..b', 'name.v2'])('allows %j', async (arg) => {
    const endpoint = `/definitions/agent/${encodeURIComponent(arg)}`;
    const scope = nock(TEST_BASE_URL).get(apiPath(endpoint)).reply(200, { data: 'ok' });
    await makeClient().get(endpoint);
    expect(scope.isDone()).toBe(true);
  });

  it('ignores dots in the query string', async () => {
    const scope = nock(TEST_BASE_URL).get(apiPath('/search')).query({ q: '..' }).reply(200, { data: 'ok' });
    await makeClient().get('/search?q=..');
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
    const out = sanitizeString(`request failed for ${tok} at upstream`);
    expect(out).not.toContain(tok.slice(0, 12));
    expect(out).toContain('[REDACTED]');
  });

  it('redacts the shortest key ApiKeyAuth accepts (MIN_API_KEY_LENGTH 20 = prefix + 16)', () => {
    const shortest = 'ulr_Ab3-dEf_GhIjKlMn';
    expect(shortest).toHaveLength(20);
    expect(sanitizeString(`bad ${shortest} key`)).toBe('bad [REDACTED] key');
  });

  it('still redacts the alphanumeric ulr_ form and the Bearer / authorization / token= forms', () => {
    expect(sanitizeString('key ulr_abcdefghijklmnopqrstuvwxyz')).not.toContain('ulr_abcdef');
    expect(sanitizeString('Bearer abc.def-ghi')).not.toContain('abc.def');
    expect(sanitizeString('authorization: Basic Zm9vOmJhcg==')).not.toContain('Zm9vOmJhcg');
    expect(sanitizeString('token=s3cr3tvalue')).not.toContain('s3cr3tvalue');
  });
});
