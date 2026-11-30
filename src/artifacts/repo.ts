/**
 * Canonical `repo` (effectiveness-analytics spec v0.4.3 §4.2, D28, D57).
 *
 * One function so every writer computes the same value: two clients that
 * spelled one repository two ways would split one artifact into two stored
 * identities, and the server refuses rather than normalizes a non-canonical
 * form, so drift here surfaces as a 400, not as a silent split.
 *
 * - With an `origin` remote: `host/owner/name`, lower-cased, scheme, user,
 *   port and `.git` stripped. Every clone and worktree of one remote agrees.
 * - In git without a remote: `local:<sha256 of the main checkout's real path>`.
 *   The main checkout (the parent of `--git-common-dir`), not the worktree's
 *   own root, so a repository's worktrees share one value. Never reaches canon.
 * - Outside git: `local:<sha256 of the real path of the directory holding the
 *   target>`; the target's `path` is then its basename.
 * - Registry-hosted definitions: `registry:<host>` (`registryRepo`).
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Thrown when a remote URL has no `host/owner/name` reading. */
export class RepoCanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepoCanonicalizationError';
  }
}

/**
 * A remote URL safe to put in a message: any `user:password@` / `token@` userinfo is replaced
 * by `***@`. Remotes routinely embed CI tokens (`https://x-access-token:…@github.com/…`), and
 * an error message lands in logs (dx-validator, 0.21.0 pre-publish: the raw URL was echoed).
 */
export function redactRemote(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, '$1***@').replace(/^[^@/:]+@(?=[^/:]+:)/, '***@');
}

const EXPECTED_REMOTE = 'expected https://host/owner/name, ssh://host/owner/name or git@host:owner/name';

/**
 * The canonical form of a git remote URL, or throws.
 *
 * Accepts `https://[user@]host[:port]/owner/name[.git][/]`, `ssh://[user@]host[:port]/owner/name[.git]`,
 * `git://…`, and scp-like `[user@]host:owner/name[.git]`. A remote with more
 * than two path segments (`host/group/sub/name`) keeps the first and last:
 * the server's form is exactly three segments. *That loses the subgroup*, so
 * two GitLab projects `g/a/x` and `g/b/x` would collide. No UluOps remote has
 * a subgroup today; the limitation is stated rather than resolved.
 */
export function canonicalRemote(url: string): string {
  const raw = url.trim();
  let host: string;
  let pathPart: string;
  const schemed = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(raw);
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(raw);
  if (schemed) {
    host = schemed[1] as string;
    pathPart = schemed[2] as string;
  } else if (scp) {
    host = scp[1] as string;
    pathPart = scp[2] as string;
  } else {
    throw new RepoCanonicalizationError(`cannot read host/owner/name from remote '${redactRemote(raw)}' (${EXPECTED_REMOTE})`);
  }
  const segments = pathPart.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').filter((s) => s.length > 0);
  if (segments.length < 2) throw new RepoCanonicalizationError(`remote '${redactRemote(raw)}' has no owner/name (${EXPECTED_REMOTE})`);
  const owner = segments[0] as string;
  const name = segments[segments.length - 1] as string;
  return `${host}/${owner}/${name}`.toLowerCase();
}

/** `local:` + sha256 of an absolute real path. */
export function localRepo(realRoot: string): string {
  return `local:${createHash('sha256').update(realRoot, 'utf8').digest('hex')}`;
}

/**
 * The registry instance a `registry:<host>` repo names when no override is set (effectiveness-analytics
 * D72). `<host>` is an identity, not a locator: it names one registry, the same for every writer. In
 * production it is also the host of the registry's pages, which nothing relies on.
 */
export const DEFAULT_REGISTRY_HOST = 'registry.uluops.ai';

/** The one environment variable that overrides {@link DEFAULT_REGISTRY_HOST} (D72). */
export const REGISTRY_HOST_ENV = 'ULUOPS_REGISTRY_HOST';

/**
 * The registry instance name every writer uses (D72): `ULUOPS_REGISTRY_HOST` when set and non-blank,
 * else `registry.uluops.ai`. The override names a local or staging registry with any stable name, so
 * its artifacts say which registry they came from. Two writers must never use different values for the
 * same registry: the name is part of the artifact's identity, and a second value splits one definition
 * version into two artifacts.
 *
 * @param env The environment to read; defaults to `process.env` (pass one in tests).
 * @returns The trimmed override, or {@link DEFAULT_REGISTRY_HOST}. The value is not validated here:
 *   `registryRepo` normalizes it exactly as it does an explicit `host` (scheme, userinfo and path
 *   dropped, lower-cased, port kept).
 */
export function resolveRegistryHost(env: NodeJS.ProcessEnv = process.env): string {
  const v = env[REGISTRY_HOST_ENV]?.trim();
  return v ? v : DEFAULT_REGISTRY_HOST;
}

/**
 * `registry:<host>` for a registry-hosted definition version (D57). Accepts a bare host or a URL:
 * the scheme, any `user[:password]@` userinfo and any path are dropped, the rest is lower-cased,
 * and a port is kept (`localhost:3002`), unlike a git remote's. Userinfo is dropped so that a
 * credential in a configured URL never reaches a stored identity.
 *
 * @throws RepoCanonicalizationError when nothing is left of the host (`https://`, `/`); the message
 *   shows the input with any userinfo redacted.
 */
export function registryRepo(host: string): string {
  const h = host.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '').replace(/\/.*$/, '');
  if (h.length === 0) {
    throw new RepoCanonicalizationError(`registry host '${redactRemote(host.trim())}' has no host part (expected a host such as registry.uluops.ai or localhost:3002)`);
  }
  return `registry:${h}`;
}

/** `realpath`, or the resolved path when it does not exist (a target missing at spawn still gets a repo). */
async function realOrResolved(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    return stdout.trim();
  } catch {
    return null;
  }
}

export interface RepoLocation {
  /** The canonical repo string. */
  repo: string;
  /** The absolute real directory `path` is relative to: the checkout (or worktree) root, or for a target outside git, its parent directory. */
  root: string;
  /** How `repo` was found. */
  source: 'remote' | 'local-git' | 'local-dir';
}

/**
 * Where `target` lives: its canonical repo and the root its `path` is relative to.
 * `isDirectory` says whether `target` names a directory (git is asked from it;
 * for a file, from its parent).
 */
export async function locateRepo(target: string, isDirectory: boolean): Promise<RepoLocation> {
  const abs = isAbsolute(target) ? target : resolve(target);
  const probe = isDirectory ? abs : dirname(abs);
  const top = await git(probe, ['rev-parse', '--show-toplevel']);
  if (top !== null && top.length > 0) {
    const root = await realpath(top);
    const remote = await git(root, ['config', '--get', 'remote.origin.url']);
    if (remote !== null && remote.length > 0) {
      try {
        return { repo: canonicalRemote(remote), root, source: 'remote' };
      } catch (error) {
        if (error instanceof RepoCanonicalizationError) throw new RepoCanonicalizationError(`the 'origin' remote of ${root}: ${error.message}`);
        throw error;
      }
    }
    const common = await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const mainRoot = common !== null && common.length > 0 ? await realpath(dirname(common)) : root;
    return { repo: localRepo(mainRoot), root, source: 'local-git' };
  }
  const root = await realOrResolved(dirname(abs));
  return { repo: localRepo(root), root, source: 'local-dir' };
}
