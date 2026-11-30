/**
 * `@uluops/sdk-core/artifacts` (effectiveness-analytics checklist P3-2).
 *
 * The three checklist controls are the `describe('P3-2 control …')` blocks.
 * Real git repositories in a temp directory, not mocks: the functions shell out
 * to git, and what they must agree on is git's own answers across clones and
 * worktrees.
 *
 * SERVER_* below are copied from ops-api `src/business-objects/run-artifact.ts`
 * (4d4b150a, which adds D65's root path `.`). The server refuses a non-canonical form with a 400 and never
 * rewrites it, so every value these functions emit must pass them. A change
 * there must be copied here.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalRemote,
  describeArtifact,
  describeRegistryArtifact,
  registryRepo,
  ArtifactDescribeError,
  resolveRegistryHost,
  DEFAULT_REGISTRY_HOST,
  REGISTRY_HOST_ENV,
  hashTree,
  locateRepo,
  conventionPredecessor,
  parseVersionedName,
  TREE_IGNORED_NAMES,
} from '../src/artifacts/index.js';

const HOST = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+';
const SEGMENT = '[a-z0-9._-]+';
const SERVER_REMOTE_REPO = new RegExp(`^${HOST}/${SEGMENT}/${SEGMENT}$`);
const SERVER_LOCAL_REPO = /^local:[0-9a-f]{64}$/;
const SERVER_REGISTRY_REPO = new RegExp(`^registry:(?:${HOST}|localhost)(?::[0-9]{1,5})?$`);
const SERVER_HASH = /^(?:sha256|tree):[0-9a-f]{64}$/;
function serverPathOk(p: string): boolean {
  if (p === '.') return true; // D65: exactly '.' is the repository root
  const segs = p.split('/');
  return p.length > 0 && !p.startsWith('/') && !p.includes('\\') && p === p.normalize('NFC')
    && !segs.includes('..') && !segs.includes('.') && !segs.includes('') && segs.every((s) => s === s.trim());
}

const g = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', '-C', cwd, ...args], { encoding: 'utf8' }).trim();

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdkcore-artifacts-')));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function newRepo(name: string, remote?: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  g(dir, 'init', '-q');
  if (remote) g(dir, 'remote', 'add', 'origin', remote);
  mkdirSync(join(dir, 'specs', 'drafts'), { recursive: true });
  writeFileSync(join(dir, 'specs', 'drafts', 'a.md'), 'alpha\n');
  writeFileSync(join(dir, 'specs', 'drafts', 'b.md'), 'beta\n');
  writeFileSync(join(dir, 'README.md'), 'readme\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

describe('P3-2 control: one canonical repo across remote spellings, clones and worktrees', () => {
  const spellings = [
    'git@github.com:Uluops/Ops-Uluops-API.git',
    'git@github.com:Uluops/Ops-Uluops-API',
    'https://github.com/Uluops/Ops-Uluops-API.git',
    'https://github.com/uluops/ops-uluops-api',
    'https://x-access-token:abc@github.com/Uluops/ops-uluops-api.git/',
    'ssh://git@github.com:22/Uluops/ops-uluops-api.git',
    'git://github.com/uluops/ops-uluops-api.git',
  ];

  it('every remote spelling yields github.com/uluops/ops-uluops-api', () => {
    const values = new Set(spellings.map(canonicalRemote));
    expect([...values]).toEqual(['github.com/uluops/ops-uluops-api']);
    expect(SERVER_REMOTE_REPO.test('github.com/uluops/ops-uluops-api')).toBe(true);
  });

  it('an ssh clone, an https clone and a worktree of the same repo locate to one repo', async () => {
    const sshClone = newRepo('ssh-clone', spellings[0]);
    const httpsClone = newRepo('https-clone', spellings[2]);
    const wt = join(base, 'ssh-clone-wt');
    g(sshClone, 'worktree', 'add', '-q', wt);
    const found = await Promise.all([sshClone, httpsClone, wt].map((d) => locateRepo(join(d, 'specs'), true)));
    expect(new Set(found.map((f) => f.repo))).toEqual(new Set(['github.com/uluops/ops-uluops-api']));
    expect(found.every((f) => f.source === 'remote')).toBe(true);
    // the worktree's paths are relative to the worktree, not the main checkout
    expect(found[2]?.root).toBe(realpathSync(wt));
  });

  it('without a remote, a checkout and its worktree share one local: value; another checkout does not', async () => {
    const a = newRepo('no-remote-a');
    const b = newRepo('no-remote-b');
    const wt = join(base, 'no-remote-a-wt');
    g(a, 'worktree', 'add', '-q', wt);
    const [ra, rwt, rb] = await Promise.all([a, wt, b].map((d) => locateRepo(join(d, 'README.md'), false)));
    expect(ra?.repo).toMatch(SERVER_LOCAL_REPO);
    expect(rwt?.repo).toBe(ra?.repo);
    expect(rb?.repo).not.toBe(ra?.repo);
  });

  it('never echoes a credential from a remote URL in an error (dx-validator F1)', async () => {
    for (const url of ['https://user:SECRET-TOKEN@github.com', 'https://x-access-token:SECRET-TOKEN@github.com/onlyowner', 'SECRET-TOKEN@host:onlyname']) {
      let message = '';
      try { canonicalRemote(url); } catch (e) { message = (e as Error).message; }
      expect(message).not.toBe('');
      expect(message).not.toContain('SECRET-TOKEN');
      expect(message).toMatch(/\*\*\*@/);
      expect(message).toMatch(/expected https:\/\/host\/owner\/name/);
    }
    // and through describeArtifact, which names the remote and the repository
    const repo = newRepo('leaky', 'https://user:SECRET-TOKEN@github.com');
    const err = await describeArtifact({ target: join(repo, 'README.md'), kind: 'docs' }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/the 'origin' remote of /);
    expect((err as Error).message).not.toContain('SECRET-TOKEN');
  });

  it('a credential in a canonicalizable remote never reaches the repo value', () => {
    expect(canonicalRemote('https://x-access-token:SECRET-TOKEN@github.com/Org/Repo.git')).toBe('github.com/org/repo');
  });

  it('refuses a remote it cannot read rather than inventing a repo', () => {
    expect(() => canonicalRemote('not a url')).toThrow(/host\/owner\/name/);
    expect(() => canonicalRemote('https://github.com/onlyowner')).toThrow(/owner\/name/);
  });
});

describe('P3-2 control: two working trees of a directory on one commit hash differently', () => {
  it('a dirty worktree of the same commit gives a different tree: hash; a clean one gives the same', async () => {
    const main = newRepo('tree-main', 'git@github.com:u/tree.git');
    const wtClean = join(base, 'tree-clean');
    const wtDirty = join(base, 'tree-dirty');
    g(main, 'worktree', 'add', '-q', wtClean);
    g(main, 'worktree', 'add', '-q', wtDirty);
    writeFileSync(join(wtDirty, 'specs', 'drafts', 'a.md'), 'alpha edited\n');
    const [m, c, d] = await Promise.all([main, wtClean, wtDirty].map((r) => describeArtifact({ target: join(r, 'specs'), kind: 'spec' })));
    expect(m?.hash).toMatch(/^tree:[0-9a-f]{64}$/);
    expect(c?.hash).toBe(m?.hash);
    expect(d?.hash).not.toBe(m?.hash);
    expect(g(main, 'rev-parse', 'HEAD')).toBe(g(wtDirty, 'rev-parse', 'HEAD')); // same commit: the difference is the working tree
  });
});

describe('P3-2 control: a commit that touches only files outside the target leaves its hash unchanged', () => {
  it('file and directory hashes survive an unrelated commit; an edit inside the target changes them', async () => {
    const repo = newRepo('unrelated', 'git@github.com:u/unrelated.git');
    const dirBefore = await describeArtifact({ target: join(repo, 'specs'), kind: 'spec' });
    const fileBefore = await describeArtifact({ target: join(repo, 'specs', 'drafts', 'a.md'), kind: 'spec' });
    writeFileSync(join(repo, 'README.md'), 'readme changed\n');
    g(repo, 'commit', '-q', '-am', 'unrelated');
    expect((await describeArtifact({ target: join(repo, 'specs'), kind: 'spec' })).hash).toBe(dirBefore.hash);
    expect((await describeArtifact({ target: join(repo, 'specs', 'drafts', 'a.md'), kind: 'spec' })).hash).toBe(fileBefore.hash);
    // the control's control: an edit inside the target does change both
    writeFileSync(join(repo, 'specs', 'drafts', 'a.md'), 'alpha changed\n');
    expect((await describeArtifact({ target: join(repo, 'specs'), kind: 'spec' })).hash).not.toBe(dirBefore.hash);
    expect((await describeArtifact({ target: join(repo, 'specs', 'drafts', 'a.md'), kind: 'spec' })).hash).not.toBe(fileBefore.hash);
  });
});

describe('the tree: manifest', () => {
  it('is locked: a fixed fixture hashes to a fixed value (the serialization is a contract)', async () => {
    const dir = join(base, 'golden');
    mkdirSync(join(dir, 'd', 'a'), { recursive: true });
    writeFileSync(join(dir, 'd', 'a.txt'), 'x');
    writeFileSync(join(dir, 'd', 'a', 'y.txt'), 'y');
    // A directory walk visits d/a/ before d/a.txt; byte order puts d/a.txt first ('.' 0x2e < '/' 0x2f),
    // so this fixture fails if the entries are not sorted. Computed independently below.
    const { createHash } = await import('node:crypto');
    const hex = (s: string): string => createHash('sha256').update(s).digest('hex');
    const expected = `tree:${hex(`d/a.txt\0${hex('x')}\0d/a/y.txt\0${hex('y')}\0`)}`;
    expect(await hashTree(dir, join(dir, 'd'))).toBe(expected);
  });

  it('skips symlinks and .git, node_modules, dist at any depth', async () => {
    const dir = join(base, 'ignores');
    mkdirSync(join(dir, 't', 'inner'), { recursive: true });
    writeFileSync(join(dir, 't', 'keep.txt'), 'k');
    const plain = await hashTree(dir, join(dir, 't'));
    for (const name of TREE_IGNORED_NAMES) {
      mkdirSync(join(dir, 't', 'inner', name), { recursive: true });
      writeFileSync(join(dir, 't', 'inner', name, 'junk'), 'junk');
    }
    writeFileSync(join(dir, 't', '.git'), 'gitdir: elsewhere\n'); // a worktree's .git is a file
    symlinkSync(join(dir, 't', 'keep.txt'), join(dir, 't', 'link.txt'));
    expect(await hashTree(dir, join(dir, 't'))).toBe(plain);
    writeFileSync(join(dir, 't', 'inner', 'counted.txt'), 'c'); // control: a real file does count
    expect(await hashTree(dir, join(dir, 't'))).not.toBe(plain);
  });

  it('uses NFC paths, so an NFD file name hashes like its NFC twin', async () => {
    const nfc = join(base, 'nfc');
    const nfd = join(base, 'nfd');
    for (const [dir, name] of [[nfc, 'café.md'], [nfd, 'café.md']] as const) {
      mkdirSync(join(dir, 'p'), { recursive: true });
      writeFileSync(join(dir, 'p', name), 'same');
    }
    expect(await hashTree(nfd, join(nfd, 'p'))).toBe(await hashTree(nfc, join(nfc, 'p')));
  });
});

describe('describeArtifact', () => {
  it('emits only values the server accepts as canonical', async () => {
    const repo = newRepo('canon', 'git@github.com:Org/Canon.git');
    const a = await describeArtifact({ target: join(repo, 'specs', 'drafts', 'a.md'), kind: 'spec' });
    expect(a).toEqual({ kind: 'spec', kindSource: 'caller', repo: 'github.com/org/canon', path: 'specs/drafts/a.md', hash: expect.stringMatching(SERVER_HASH), role: 'primary' });
    expect(serverPathOk(a.path)).toBe(true);
  });

  it('a missing target yields hash null with a hashError, not a throw', async () => {
    const repo = newRepo('missing', 'git@github.com:u/missing.git');
    const a = await describeArtifact({ target: join(repo, 'specs', 'drafts', 'gone.md'), kind: 'spec' });
    expect([a.hash, a.hashError]).toEqual([null, 'target does not exist at spawn']);
  });

  it('an unreadable target yields a hashError', async () => {
    if (process.getuid?.() === 0) return; // root reads anything; the gate runs as root
    const repo = newRepo('unreadable', 'git@github.com:u/unreadable.git');
    const f = join(repo, 'specs', 'drafts', 'a.md');
    chmodSync(f, 0o000);
    try {
      const a = await describeArtifact({ target: f, kind: 'spec' });
      expect([a.hash, a.hashError]).toEqual([null, 'target is not readable at spawn']);
    } finally {
      chmodSync(f, 0o644);
    }
  });

  it('outside git: local: of the parent directory, path is the basename', async () => {
    const dir = join(base, 'plain-dir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.md'), 'n');
    const a = await describeArtifact({ target: join(dir, 'notes.md'), kind: 'docs' });
    expect(a.repo).toMatch(SERVER_LOCAL_REPO);
    expect(a.path).toBe('notes.md');
  });

  it('an explicit revisionOf is the caller\'s; one outside the repo is refused', async () => {
    const repo = newRepo('explicit', 'git@github.com:u/explicit.git');
    const a = await describeArtifact({ target: join(repo, 'specs', 'drafts', 'b.md'), kind: 'spec', revisionOf: join(repo, 'specs', 'drafts', 'a.md') });
    expect([a.revisionOf, a.revisionOfSource]).toEqual(['specs/drafts/a.md', 'caller']);
    await expect(describeArtifact({ target: join(repo, 'README.md'), kind: 'docs', revisionOf: join(base, 'elsewhere.md') })).rejects.toThrow(/same repo/);
  });

  it("the repository root is path '.', hashed as a tree over the whole checkout (D65)", async () => {
    const repo = newRepo('rootself', 'git@github.com:u/rootself.git');
    const a = await describeArtifact({ target: repo, kind: 'code' });
    expect([a.repo, a.path]).toEqual(['github.com/u/rootself', '.']);
    expect(serverPathOk(a.path)).toBe(true);
    expect(a.hash).toMatch(/^tree:[0-9a-f]{64}$/);
    // a subdirectory's tree differs from the root's; the root's changes with a file outside the subdirectory
    const sub = await describeArtifact({ target: join(repo, 'specs'), kind: 'spec' });
    expect(sub.hash).not.toBe(a.hash);
    writeFileSync(join(repo, 'README.md'), 'changed\n');
    expect((await describeArtifact({ target: repo, kind: 'code' })).hash).not.toBe(a.hash);
    // a root is never a predecessor
    await expect(describeArtifact({ target: join(repo, 'README.md'), kind: 'docs', revisionOf: repo })).rejects.toThrow(/repository root/);
  });
});

describe('a target reached through a symlink (0.21.1)', () => {
  // The suite's own base is realpath'd (beforeAll), which is why no test here ever reached
  // a target through a symlink, and 0.21.0 shipped refusing every such target. On macOS
  // that is everything under /tmp and /var, and any symlinked checkout.
  it('declares the same artifact through a symlinked path as through the real one', async () => {
    const repo = newRepo('linked', 'git@github.com:u/linked.git');
    const link = join(base, 'linked-alias');
    symlinkSync(repo, link);
    const real = await describeArtifact({ target: join(repo, 'specs', 'drafts', 'a.md'), kind: 'spec' });
    const viaLink = await describeArtifact({ target: join(link, 'specs', 'drafts', 'a.md'), kind: 'spec' });
    expect(viaLink).toEqual(real);
    expect(await describeArtifact({ target: join(link, 'specs'), kind: 'spec' })).toEqual(await describeArtifact({ target: join(repo, 'specs'), kind: 'spec' }));
    expect((await describeArtifact({ target: link, kind: 'code' })).path).toBe('.');
    const b = await describeArtifact({ target: join(link, 'specs', 'drafts', 'b.md'), kind: 'spec', revisionOf: join(link, 'specs', 'drafts', 'a.md') });
    expect(b.revisionOf).toBe('specs/drafts/a.md');
  });

  it('outside git, and for a target missing at spawn', async () => {
    const dir = join(base, 'plain-linked');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.md'), 'n');
    const link = join(base, 'plain-linked-alias');
    symlinkSync(dir, link);
    expect(await describeArtifact({ target: join(link, 'notes.md'), kind: 'docs' })).toEqual(await describeArtifact({ target: join(dir, 'notes.md'), kind: 'docs' }));
    const gone = await describeArtifact({ target: join(link, 'gone.md'), kind: 'docs' });
    expect([gone.path, gone.hash, gone.hashError]).toEqual(['gone.md', null, 'target does not exist at spawn']);
  });
});

describe('input validation for JavaScript callers', () => {
  it('names a missing target, a missing or invalid kind, and missing registry fields', async () => {
    await expect(describeArtifact({} as never)).rejects.toThrow(/target is required/);
    await expect(describeArtifact({ target: '.' } as never)).rejects.toThrow(/kind must be one of spec, plan.*\(got nothing\)/);
    await expect(describeArtifact({ target: '.', kind: 'bogus' } as never)).rejects.toThrow(/kind must be one of .*\(got 'bogus'\)/);
    expect(() => describeRegistryArtifact({} as never)).toThrow(/org is required/);
    expect(() => describeRegistryArtifact({ type: 'agent', name: 'n', version: '1', yaml: '' } as never)).toThrow(/org is required/);
    expect(() => describeRegistryArtifact({ org: 'o', type: 'agent', name: 'n', version: '1' } as never)).toThrow(/yaml is required/);
    expect(() => describeRegistryArtifact({ host: '  ', org: 'o', type: 'agent', name: 'n', version: '1', yaml: '' })).toThrow(/host is required/);
  });
});

describe('the versioned-filename convention (D14)', () => {
  it('finds the nearest lower version by number, in the same or the drafts/completed counterpart', async () => {
    const repo = newRepo('convention', 'git@github.com:u/convention.git');
    const drafts = join(repo, 'specs', 'drafts');
    const completed = join(repo, 'specs', 'completed');
    mkdirSync(completed, { recursive: true });
    for (const n of ['x-spec-v0_2_0.md', 'x-spec-v0_9_3.md', 'x-spec-v0_10_0.md', 'x-spec-v0_10_0.txt', 'y-spec-v0_9_9.md']) writeFileSync(join(drafts, n), n);
    writeFileSync(join(completed, 'x-spec-v0_9_5.md'), 'moved earlier');
    writeFileSync(join(completed, 'x-spec-v0_10_0.md'), 'same version, moved: not a predecessor');
    expect(await conventionPredecessor(join(drafts, 'x-spec-v0_10_0.md'))).toBe(join(completed, 'x-spec-v0_9_5.md'));
    expect(await conventionPredecessor(join(drafts, 'x-spec-v0_2_0.md'))).toBeNull();
    const a = await describeArtifact({ target: join(drafts, 'x-spec-v0_10_0.md'), kind: 'spec' });
    expect([a.revisionOf, a.revisionOfSource]).toEqual(['specs/completed/x-spec-v0_9_5.md', 'convention']);
    const none = await describeArtifact({ target: join(drafts, 'x-spec-v0_10_0.md'), kind: 'spec', revisionOf: null });
    expect(none).not.toHaveProperty('revisionOf');
  });

  it('parses only -vMAJ_MIN_PATCH names', () => {
    expect(parseVersionedName('a-v1_2_3.md')).toEqual({ stem: 'a', ext: '.md', version: [1, 2, 3] });
    expect(parseVersionedName('a-v1_2.md')).toBeNull();
    expect(parseVersionedName('a.md')).toBeNull();
  });
});

describe('describeRegistryArtifact', () => {
  const base = { org: 'ulu-labs', type: 'agent', name: 'docker-validator', version: '3.1.0', yaml: 'name: x\n' };

  it('registry:<host>, the org URL path orgs/<org>/definitions/<type>/<name>@<version> (D71), sha256 of the raw YAML bytes', () => {
    const a = describeRegistryArtifact({ ...base, host: 'https://Registry.UluOps.ai/api' });
    expect(a.repo).toBe('registry:registry.uluops.ai');
    expect(SERVER_REGISTRY_REPO.test(a.repo)).toBe(true);
    expect(a.path).toBe('orgs/ulu-labs/definitions/agent/docker-validator@3.1.0');
    expect(serverPathOk(a.path)).toBe(true);
    // raw bytes: key order matters here, unlike computeHash
    expect(describeRegistryArtifact({ ...base, yaml: 'a: 1\nb: 2\n' }).hash)
      .not.toBe(describeRegistryArtifact({ ...base, yaml: 'b: 2\na: 1\n' }).hash);
  });

  it('the same type/name@version in two orgs is two artifacts (D71)', () => {
    expect(describeRegistryArtifact({ ...base, org: 'acme' }).path).not.toBe(describeRegistryArtifact(base).path);
  });

  describe('host (D72)', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('defaults to registry.uluops.ai when no host is passed and no override is set', () => {
      vi.stubEnv(REGISTRY_HOST_ENV, '');
      expect(DEFAULT_REGISTRY_HOST).toBe('registry.uluops.ai');
      expect(resolveRegistryHost()).toBe('registry.uluops.ai');
      expect(describeRegistryArtifact(base).repo).toBe('registry:registry.uluops.ai');
    });

    it('ULUOPS_REGISTRY_HOST overrides the default, port included, and still passes the server form', () => {
      vi.stubEnv('ULUOPS_REGISTRY_HOST', 'http://localhost:3001');
      const a = describeRegistryArtifact(base);
      expect(a.repo).toBe('registry:localhost:3001');
      expect(SERVER_REGISTRY_REPO.test(a.repo)).toBe(true);
    });

    it('a blank override falls back to the default; an explicit host wins over both', () => {
      vi.stubEnv('ULUOPS_REGISTRY_HOST', '   ');
      expect(resolveRegistryHost()).toBe('registry.uluops.ai');
      vi.stubEnv('ULUOPS_REGISTRY_HOST', 'staging.registry.example');
      expect(describeRegistryArtifact({ ...base, host: 'registry.uluops.ai' }).repo).toBe('registry:registry.uluops.ai');
    });

    it('reads an explicit env object when given one', () => {
      expect(resolveRegistryHost({ ULUOPS_REGISTRY_HOST: 'r.example' })).toBe('r.example');
      expect(resolveRegistryHost({})).toBe('registry.uluops.ai');
    });
  });

  it('drops userinfo from a host, so a credential never reaches the stored repo', () => {
    expect(describeRegistryArtifact({ ...base, host: 'https://user:tok3n@Registry.Example:8443/api' }).repo).toBe('registry:registry.example:8443');
    expect(registryRepo('deploy@registry.example')).toBe('registry:registry.example');
  });

  it('a host with no host part throws ArtifactDescribeError naming its source and redacting userinfo', () => {
    vi.stubEnv('ULUOPS_REGISTRY_HOST', 'https://');
    expect(() => describeRegistryArtifact(base)).toThrow(ArtifactDescribeError);
    expect(() => describeRegistryArtifact(base)).toThrow(/ULUOPS_REGISTRY_HOST 'https:\/\/' has no host part/);
    vi.unstubAllEnvs();
    expect(() => describeRegistryArtifact({ ...base, host: 'https://u:secret@/' })).toThrow(/^host 'https:\/\/\*\*\*@\/' has no host part/);
    expect(() => describeRegistryArtifact({ ...base, host: 'https://u:secret@/' })).not.toThrow(/secret/);
  });

  it('org must be a slug, not an org id or a mixed-case name', () => {
    for (const org of ['Ulu-Labs', '4e117762-ddbf-4836-8786-65b3a9f1e04b', 'ulu_labs', '-ulu']) {
      expect(() => describeRegistryArtifact({ ...base, org }), org).toThrow(/is not an org slug/);
    }
    expect(describeRegistryArtifact({ ...base, org: 'test-org-2' }).path).toBe('orgs/test-org-2/definitions/agent/docker-validator@3.1.0');
  });

  it('links to the previous version as revisionOf (D78), and omits it for a first version', () => {
    const a = describeRegistryArtifact({ ...base, previousVersion: '3.0.2' });
    expect(a.revisionOf).toBe('orgs/ulu-labs/definitions/agent/docker-validator@3.0.2');
    expect(a.revisionOfSource).toBe('caller');
    expect(serverPathOk(a.revisionOf!)).toBe(true);
    const first = describeRegistryArtifact(base);
    expect('revisionOf' in first).toBe(false);
    expect('revisionOfSource' in first).toBe(false);
  });

  it('refuses a previousVersion equal to version, blank, or not one segment', () => {
    expect(() => describeRegistryArtifact({ ...base, previousVersion: '3.1.0' })).toThrow(/not its own predecessor/);
    expect(() => describeRegistryArtifact({ ...base, previousVersion: '  ' })).toThrow(/previousVersion is required/);
    expect(() => describeRegistryArtifact({ ...base, previousVersion: '1.0.0/x' })).toThrow(/not a single path segment/);
  });

  it('refuses a segment that would change the path shape', () => {
    for (const [k, v] of [['org', 'a/b'], ['name', '..'], ['type', 'agent\\x'], ['version', ' 1.0.0'], ['org', '.'], ['name', 'a@b'], ['version', '1.0.0@x']] as const) {
      expect(() => describeRegistryArtifact({ ...base, [k]: v }), `${k}=${JSON.stringify(v)}`).toThrow(/not a single path segment/);
    }
  });
});
