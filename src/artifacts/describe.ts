/**
 * One artifact declaration, assembled from the shared functions (D57).
 *
 * This is what `ulu artifact describe` prints and what `@uluops/core` attaches
 * to an instance before it starts: repo and path from `locateRepo`, the spawn
 * hash from `hashFile` / `hashTree`, and `revisionOf` either from the caller or
 * from the versioned-filename convention. Call it **before the agent starts**:
 * the hash is the revision at spawn (D15), and an edit made after this call
 * must not reach the stored hash.
 *
 * It never throws for a target it cannot hash. A missing or unreadable target,
 * or a directory over `TREE_MAX_FILES`, yields `hash: null` with `hashError`
 * saying why, which the server accepts and counts in A5. It throws only for a
 * caller error it cannot represent: a `revisionOf` outside the target's repo or
 * at its root, or a remote with no `host/owner/name` reading. A target that is
 * the repository root gets `path: '.'` (D65; needs ops-api 4d4b150a or later).
 */

import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { ArtifactHashError, hashBytes, hashFile, hashTree, REPO_ROOT_PATH, toRepoPath } from './hash.js';
import { locateRepo, registryRepo, resolveRegistryHost, redactRemote, RepoCanonicalizationError, REGISTRY_HOST_ENV, type RepoLocation } from './repo.js';
import { conventionPredecessor } from './revision.js';
import { ARTIFACT_KINDS, type ArtifactDeclaration, type ArtifactKind, type ArtifactKindSource, type ArtifactRole } from './types.js';

export interface DescribeArtifactOptions {
  /** The file or directory, absolute or relative to `process.cwd()`. */
  target: string;
  kind: ArtifactKind;
  /** Default `caller`. A harness that picks the kind itself says `harness`; a kind the model chose is `model`. */
  kindSource?: ArtifactKindSource;
  /** Default `primary`. */
  role?: ArtifactRole;
  /**
   * The predecessor (D14). A path (absolute or cwd-relative) is the caller's
   * link. `'convention'` (the default) reads the versioned-filename convention
   * and links nothing when it finds no predecessor. `null` links nothing.
   */
  revisionOf?: string | 'convention' | null;
}

export class ArtifactDescribeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactDescribeError';
  }
}

function reason(err: unknown): string {
  if (err instanceof ArtifactHashError) return err.message;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOENT') return 'target does not exist at spawn';
  if (code === 'EACCES' || code === 'EPERM') return 'target is not readable at spawn';
  if (code === 'EISDIR') return 'target changed from a file to a directory while it was hashed';
  return `target could not be hashed at spawn: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
}

/**
 * The target's real path. `locateRepo` returns a realpath'd root, so a target reached
 * through a symlink (macOS `/tmp` and `/var`, a symlinked checkout) must be resolved the
 * same way, or it reads as outside its own repository. 0.21.0 did not, and refused every
 * such target. A target missing at spawn resolves through its parent.
 */
async function realTarget(p: string): Promise<string> {
  const abs = isAbsolute(p) ? p : resolve(p);
  try {
    return await realpath(abs);
  } catch {
    try {
      return join(await realpath(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

function requireKind(kind: unknown): void {
  if (typeof kind !== 'string' || !(ARTIFACT_KINDS as readonly string[]).includes(kind)) {
    throw new ArtifactDescribeError(`kind must be one of ${ARTIFACT_KINDS.join(', ')} (got ${kind === undefined ? 'nothing' : `'${String(kind)}'`})`);
  }
}

function requireString(value: unknown, name: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) throw new ArtifactDescribeError(`${name} is required (a non-empty string)`);
}

/**
 * The declaration for a file or directory. Call it **before the agent starts**: the hash is the
 * revision at spawn. A target it cannot hash (missing, unreadable, a directory over
 * `TREE_MAX_FILES`) gets `hash: null` and a `hashError` instead of an exception; the repository
 * root gets `path: '.'`.
 *
 * @throws ArtifactDescribeError for a missing `target`, a `kind` outside `ARTIFACT_KINDS`, or a
 *   `revisionOf` outside the target's repo or at its root.
 * @throws RepoCanonicalizationError when the `origin` remote has no `host/owner/name` reading.
 * @example
 * const a = await describeArtifact({ target: 'specs/drafts/x-spec-v0_4_3.md', kind: 'spec' });
 */
export async function describeArtifact(opts: DescribeArtifactOptions): Promise<ArtifactDeclaration> {
  // Checked here, not only by the types: a JavaScript caller (or a value from a CLI flag or a
  // config file) would otherwise get a raw Node TypeError, or a declaration the tracker 400s later.
  requireString(opts?.target, 'target');
  requireKind(opts.kind);
  const abs = await realTarget(opts.target);
  let kindOfTarget: 'file' | 'directory' | 'missing' = 'missing';
  let statError: unknown = null;
  try {
    const st = await stat(abs);
    kindOfTarget = st.isDirectory() ? 'directory' : 'file';
  } catch (err) {
    statError = err;
  }

  const loc: RepoLocation = await locateRepo(abs, kindOfTarget === 'directory');
  // The root itself is '.' (D65): a whole-checkout review, hashed as a tree.
  const path = toRepoPath(loc.root, abs);
  if (path.startsWith('../')) {
    throw new ArtifactDescribeError(`target '${abs}' is not inside its repository root '${loc.root}'`);
  }

  let hash: string | null = null;
  let hashError: string | null = null;
  if (statError !== null) {
    hashError = reason(statError);
  } else {
    try {
      hash = kindOfTarget === 'directory' ? await hashTree(loc.root, abs) : await hashFile(abs);
    } catch (err) {
      hashError = reason(err);
    }
  }

  let revisionOf: string | null = null;
  let revisionOfSource: 'caller' | 'convention' | null = null;
  const link = opts.revisionOf === undefined ? 'convention' : opts.revisionOf;
  if (link === 'convention') {
    const pred = kindOfTarget === 'directory' ? null : await conventionPredecessor(abs);
    if (pred !== null) {
      revisionOf = toRepoPath(loc.root, pred);
      revisionOfSource = 'convention';
    }
  } else if (link !== null) {
    const predAbs = await realTarget(link);
    const rel = toRepoPath(loc.root, predAbs);
    if (rel.startsWith('../')) {
      throw new ArtifactDescribeError(`revisionOf '${predAbs}' is not inside the target's repository '${loc.root}': a predecessor lives in the same repo`);
    }
    if (rel === REPO_ROOT_PATH) {
      throw new ArtifactDescribeError('revisionOf cannot be the repository root: a root has no predecessor by name (D65)');
    }
    revisionOf = rel;
    revisionOfSource = 'caller';
  }

  return {
    kind: opts.kind,
    kindSource: opts.kindSource ?? 'caller',
    repo: loc.repo,
    path,
    ...(hash !== null ? { hash } : { hash: null, hashError }),
    ...(revisionOf !== null ? { revisionOf, revisionOfSource } : {}),
    role: opts.role ?? 'primary',
  };
}

export interface DescribeRegistryArtifactOptions {
  /**
   * The registry host; a scheme, userinfo or path is dropped. Omit it: the default is
   * `resolveRegistryHost()` (`ULUOPS_REGISTRY_HOST`, else `registry.uluops.ai`, D72), which every
   * writer shares. Pass it only to describe a definition from a registry other than the configured one.
   */
  host?: string;
  /** The owning org's slug (D71), e.g. `ulu-labs`: lower-case letters, digits and hyphens. Not the org id. */
  org: string;
  /** Definition type as the registry names it (`agent`, `command`, `workflow`, `pipeline`). */
  type: string;
  /** The definition's name, as the registry stores it. */
  name: string;
  /** The definition version, e.g. `1.2.0`. */
  version: string;
  /**
   * The same definition's previous published version (D78), e.g. `1.1.0`. The declaration then carries
   * `revisionOf: orgs/<org>/definitions/<type>/<name>@<previousVersion>` with `revisionOfSource: 'caller'`.
   * Omit it for a definition's first version. The writer looks it up; this function does not.
   */
  previousVersion?: string;
  /** The stored YAML, as stored: hashed raw, not normalized (not `computeHash`). */
  yaml: string | Uint8Array;
  /** Defaults to `definition`. */
  kind?: ArtifactKind;
  /** Defaults to `harness` (the writer, not a caller, chose the kind). */
  kindSource?: ArtifactKindSource;
  /** Defaults to `primary`. */
  role?: ArtifactRole;
}

/** The org slug grammar the platform creates (lower-case, digits, inner hyphens). */
const ORG_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A path segment the registry could have produced: no separator, no `@` (it would make
 * `name@version` ambiguous), no dot segment, no edge whitespace.
 */
function requireSegment(value: string, name: string): string {
  const v = value.normalize('NFC');
  if (v.includes('/') || v.includes('\\') || v.includes('@') || v === '.' || v === '..' || v !== v.trim()) {
    throw new ArtifactDescribeError(`${name} '${v}' is not a single path segment (no '/', '\\' or '@', not '.' or '..', no leading or trailing whitespace)`);
  }
  return v;
}

/**
 * The declaration for a registry definition version (D57 as amended by D71, D72): `registry:<host>`,
 * path `orgs/<org>/definitions/<type>/<name>@<version>`, and the sha256 of the stored YAML bytes.
 * The org makes the path unique, because the registry is unique per org. `<host>` is an identity (D72);
 * in production `https://registry.uluops.ai/<path>` also happens to be the definition's page. With
 * `previousVersion`, the declaration links to that version as its `revisionOf` (D78), so successive
 * versions of one definition form one revision chain.
 *
 * @param opts `org`, `type`, `name`, `version` and `yaml` are required; `host` defaults to
 *   `resolveRegistryHost()`; `previousVersion` is optional.
 * @returns The declaration, `kind: 'definition'` and `kindSource: 'harness'` unless given.
 * @throws ArtifactDescribeError for a missing field, a field that is not one path segment, an `org`
 *   that is not a slug, an unknown `kind`, `yaml` that is not a string or bytes, a `previousVersion`
 *   equal to `version`, or a host with no host part (the message names `host` or
 *   `ULUOPS_REGISTRY_HOST`, whichever supplied it).
 * @example
 * describeRegistryArtifact({ org: 'ulu-labs', type: 'agent', name: 'dogen-explorer', version: '1.2.0', yaml });
 * // { kind: 'definition', kindSource: 'harness', repo: 'registry:registry.uluops.ai',
 * //   path: 'orgs/ulu-labs/definitions/agent/dogen-explorer@1.2.0', hash: 'sha256:…', role: 'primary' }
 */
export function describeRegistryArtifact(opts: DescribeRegistryArtifactOptions): ArtifactDeclaration {
  if (typeof opts?.org !== 'string' || opts.org.trim().length === 0) {
    throw new ArtifactDescribeError("org is required (the owning org's slug, e.g. 'ulu-labs')");
  }
  for (const name of ['type', 'name', 'version'] as const) requireString(opts[name], name);
  if (opts.host !== undefined) requireString(opts.host, 'host');
  if (typeof opts.yaml !== 'string' && !(opts.yaml instanceof Uint8Array)) throw new ArtifactDescribeError('yaml is required (the stored YAML, as a string or bytes)');
  if (opts.kind !== undefined) requireKind(opts.kind);
  const org = requireSegment(opts.org, 'org');
  const type = requireSegment(opts.type, 'type');
  const name = requireSegment(opts.name, 'name');
  const version = requireSegment(opts.version, 'version');
  let previous: string | null = null;
  if (opts.previousVersion !== undefined) {
    requireString(opts.previousVersion, 'previousVersion');
    previous = requireSegment(opts.previousVersion, 'previousVersion');
    if (previous === version) {
      throw new ArtifactDescribeError(`previousVersion '${previous}' equals version; a version is not its own predecessor`);
    }
  }
  if (UUID.test(org) || !ORG_SLUG.test(org)) {
    throw new ArtifactDescribeError(`org '${org}' is not an org slug (lower-case letters, digits and hyphens, e.g. 'ulu-labs'); pass the slug, not the org id`);
  }
  const source = opts.host !== undefined ? 'host' : REGISTRY_HOST_ENV;
  const rawHost = opts.host ?? resolveRegistryHost();
  let repo: string;
  try {
    repo = registryRepo(rawHost);
  } catch (e) {
    if (!(e instanceof RepoCanonicalizationError)) throw e;
    throw new ArtifactDescribeError(`${source} '${redactRemote(rawHost.trim())}' has no host part (expected a host such as registry.uluops.ai or localhost:3002)`);
  }
  return {
    kind: opts.kind ?? 'definition',
    kindSource: opts.kindSource ?? 'harness',
    repo,
    path: `orgs/${org}/definitions/${type}/${name}@${version}`,
    hash: hashBytes(opts.yaml),
    ...(previous !== null
      ? { revisionOf: `orgs/${org}/definitions/${type}/${name}@${previous}`, revisionOfSource: 'caller' as const }
      : {}),
    role: opts.role ?? 'primary',
  };
}
