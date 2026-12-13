/**
 * consumer-validate run #7 (-uluops-sdk-core) follow-up: every refusal of caller-supplied input made
 * before a request is sent is a `ClientRefusedError` (code CLIENT_REFUSED, a ValidationError
 * subclass), so a consumer can tell "never sent" from "the API answered 400". Covers the baseUrl and
 * header checks that threw plain Error before, the timeout range check new in this release, the
 * credential refusals, and the no-credentials message's key page.
 */
import nock from 'nock';
import { HttpClient } from '../src/http/http-client.js';
import { ApiKeyAuth, JwtSessionAuth, createAuthStrategy } from '../src/http/auth-strategy.js';
import { loadConfig, validateCredentials } from '../src/config/loaders.js';
import { MAX_TIMEOUT_MS } from '../src/config/constants.js';
import {
  ClientRefusedError,
  ValidationError,
  createErrorFromStatus,
  isClientRefusedError,
  isValidationError,
} from '../src/errors/errors.js';
import * as root from '../src/index.js';
import * as errorsEntry from '../src/errors/index.js';
import { TEST_BASE_URL, TEST_FULL_URL, TEST_API_KEY } from './setup.js';

type Config = ConstructorParameters<typeof HttpClient>[0];
function makeClient(overrides: Partial<Config> = {}) {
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

/** Runs `fn`, asserts it threw, and returns what it threw. */
function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a throw, got none');
}

async function caughtAsync(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection, got none');
}

/** The contract every client-side refusal must meet. */
function expectRefused(e: unknown, message: RegExp): void {
  expect(e).toBeInstanceOf(ClientRefusedError);
  expect(isClientRefusedError(e)).toBe(true);
  expect(isValidationError(e)).toBe(true); // the subclass keeps existing catches working
  const err = e as ClientRefusedError;
  expect(err.name).toBe('ClientRefusedError');
  expect(err.code).toBe('CLIENT_REFUSED');
  expect(err.requestId).toBeUndefined();
  expect(err.message).toMatch(message);
}

describe('ClientRefusedError', () => {
  it('is a ValidationError with code CLIENT_REFUSED, status 400 and no requestId', () => {
    expectRefused(new ClientRefusedError('nope', { field: 'x' }), /^nope$/);
    expect(new ClientRefusedError('nope').statusCode).toBe(400);
    expect(new ClientRefusedError('nope', { field: 'x' }).details).toEqual({ field: 'x' });
  });

  it('a server 400 is a ValidationError but not a ClientRefusedError', () => {
    const fromServer = createErrorFromStatus(400, 'Validation failed', 'VALIDATION_ERROR', undefined, 'req-1');
    expect(isValidationError(fromServer)).toBe(true);
    expect(isClientRefusedError(fromServer)).toBe(false);
    expect(isClientRefusedError(new ValidationError('plain'))).toBe(false);
  });

  it('toJSON carries the name and code', () => {
    const json = new ClientRefusedError('nope').toJSON();
    expect(json.name).toBe('ClientRefusedError');
    expect(json.code).toBe('CLIENT_REFUSED');
  });

  it('is exported from the package root and the errors entry', () => {
    expect(root.ClientRefusedError).toBe(ClientRefusedError);
    expect(root.isClientRefusedError).toBe(isClientRefusedError);
    expect(errorsEntry.ClientRefusedError).toBe(ClientRefusedError);
    expect(errorsEntry.isClientRefusedError).toBe(isClientRefusedError);
    expect(root.MAX_TIMEOUT_MS).toBe(2 ** 31 - 1);
  });
});

describe('HttpClient construction refusals', () => {
  it.each([
    ['not a URL', { baseUrl: 'nota url' }, /^Invalid baseUrl: nota url/],
    ['embedded credentials', { baseUrl: 'https://u:p@api.example.com/api/v1' }, /embedded user credentials/],
    ['HTTP to a public host', { baseUrl: 'http://api.example.com/api/v1' }, /must use HTTPS/],
    ['bad authBaseUrl', { authBaseUrl: 'nota url' }, /^Invalid baseUrl: nota url/],
    ['header name', { defaultHeaders: { 'Bad Name': 'v' } }, /^Invalid header name "Bad Name"/],
    ['header value CRLF', { defaultHeaders: { 'X-A': 'v\r\nX-B: w' } }, /CR, LF, and NUL/],
    ['header value not a string', { defaultHeaders: { 'X-A': 1 as unknown as string } }, /must be strings/],
    ['X-Forwarded-For in defaultHeaders', { defaultHeaders: { 'x-forwarded-for': '1.2.3.4' } }, /X-Forwarded-For cannot be set/],
    ['forwardedFor not IPv4', { forwardedFor: '::1' }, /^Invalid forwardedFor/],
    ['authBaseUrl with credentials', { authBaseUrl: 'https://u:p@auth.example.com' }, /embedded user credentials/],
  ] as Array<[string, Partial<Config>, RegExp]>)('%s', (_label, overrides, message) => {
    expectRefused(caught(() => makeClient(overrides)), message);
  });

  it('forwardedFor refusal names the field', () => {
    expect((caught(() => makeClient({ forwardedFor: '1.2.3' })) as ClientRefusedError).details).toEqual({ field: 'forwardedFor' });
  });

  it.each([0, -1, -0.5, NaN, Infinity, -Infinity, MAX_TIMEOUT_MS + 1])('refuses timeout %s', (timeout) => {
    const e = caught(() => makeClient({ timeout }));
    expectRefused(e, /^Invalid timeout: /);
    expect((e as ClientRefusedError).details).toEqual({ field: 'timeout' });
  });

  it.each([1, 30_000, MAX_TIMEOUT_MS])('accepts timeout %s', (timeout) => {
    expect(() => makeClient({ timeout })).not.toThrow();
  });

  it('accepts an omitted or null timeout (the 30000 default)', () => {
    expect(() => makeClient({})).not.toThrow();
    expect(() => makeClient({ timeout: null as unknown as number })).not.toThrow();
  });
});

type Method = (c: HttpClient, endpoint: string, headers?: Record<string, string>) => Promise<unknown>;
const methods: Array<[string, Method]> = [
  ['request', (c, e, h) => c.request('GET', e, undefined, { headers: h })],
  ['requestRaw', (c, e, h) => c.requestRaw('GET', e, undefined, { headers: h })],
  ['requestBinary', (c, e, h) => c.requestBinary('GET', e, { headers: h })],
  ['requestStream', (c, e, h) => c.requestStream('GET', e, { headers: h })],
];

describe('HttpClient per-request refusals reject before sending', () => {
  afterEach(() => nock.cleanAll());

  it.each([
    ['dot segment', '/definitions/..', undefined, /dot segments/],
    ['malformed escape', '/definitions/%ZZ', undefined, /malformed percent-encoding/],
    ['parser-changed path', '/definitions/.\t.', undefined, /does not survive URL parsing/],
    ['X-Forwarded-For header', '/ok', { 'X-Forwarded-For': '1.2.3.4' }, /X-Forwarded-For cannot be set/],
  ] as Array<[string, string, Record<string, string> | undefined, RegExp]>)('%s', async (_l, endpoint, headers, message) => {
    for (const [name, call] of methods) {
      const sent: string[] = [];
      const scope = nock(TEST_BASE_URL).persist().get(/.*/).reply(200, { data: 'sent' });
      scope.on('request', (req: { path: string }) => sent.push(req.path));
      const e = await caughtAsync(() => call(makeClient(), endpoint, headers)).catch((x) => { throw new Error(`${name}: ${x}`); });
      expectRefused(e, message);
      expect({ name, sent }).toEqual({ name, sent: [] });
      nock.cleanAll();
    }
  });

  it('control: the same recorder sees a request that is sent, on every method', async () => {
    for (const [name, call] of methods) {
      const sent: string[] = [];
      const scope = nock(TEST_BASE_URL).persist().get(/.*/).reply(200, { data: 'sent' });
      scope.on('request', (req: { path: string }) => sent.push(req.path));
      await call(makeClient(), '/ok').catch(() => undefined);
      expect({ name, count: sent.length }).toEqual({ name, count: 1 });
      nock.cleanAll();
    }
  });
});

describe('credential refusals', () => {
  it.each([
    ['', /API key is required/],
    ['xyz_abcdefghijklmnopqrstuvwxyz', /Expected prefix/],
    ['ulr_short', /Key too short/],
    ['ulr_abcdefghijklmnop!qrstuvwx', /invalid characters/],
  ])('ApiKeyAuth refuses %j', (key, message) => {
    const e = caught(() => new ApiKeyAuth(key));
    expectRefused(e, message);
    expect((e as ClientRefusedError).details).toMatchObject({ field: 'apiKey' });
  });

  it('a too-short key carries the minimum length', () => {
    expect((caught(() => new ApiKeyAuth('ulr_short')) as ClientRefusedError).details).toEqual({ field: 'apiKey', minLength: 20 });
  });

  it('JwtSessionAuth refuses an empty initial token', () => {
    const fetchClient = { request: vi.fn() } as unknown as ConstructorParameters<typeof JwtSessionAuth>[0];
    const e = caught(() => new JwtSessionAuth(fetchClient, { email: '', password: '' }, undefined, ''));
    expectRefused(e, /Invalid session token/);
    expect((e as ClientRefusedError).details).toEqual({ field: 'sessionToken' });
  });

  it('createAuthStrategy with no credentials points at the dashboard key page', () => {
    const e = caught(() => createAuthStrategy({}));
    expectRefused(e, /No valid credentials provided/);
    expect((e as Error).message).toContain('https://app.uluops.ai/settings/api-keys');
    expect((e as Error).message).not.toContain('uluops.com');
  });

  it('validateCredentials refuses an empty set', () => {
    expectRefused(caught(() => validateCredentials({})), /No credentials found/);
  });

  it('loadConfig refuses a missing base URL', () => {
    expectRefused(caught(() => loadConfig({ apiKey: TEST_API_KEY })), /No base URL configured/);
  });
});
