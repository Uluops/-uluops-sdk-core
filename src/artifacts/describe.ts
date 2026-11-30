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
import { locateRepo, registryRepo, resolveRegistryHost, type RepoLocation } from './repo.js';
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

/** The declaration for a file or directory. */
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
   * The registry host; a scheme or path is dropped. Omit it: the default is
   * `resolveRegistryHost()` (`ULUOPS_REGISTRY_HOST`, else `registry.uluops.ai`, D72), which every
   * writer shares. Pass it only to describe a definition from a registry other than the configured one.
   */
  host?: string;
  /** The owning org's slug (D71): the path is the definition's org URL path. */
  org: string;
  /** Definition type as the registry names it (`agent`, `command`, `workflow`, `pipeline`). */
  type: string;
  name: string;
  version: string;
  /** The stored YAML, as stored: hashed raw, not normalized. */
  yaml: string | Uint8Array;
  kind?: ArtifactKind;
  kindSource?: ArtifactKindSource;
  role?: ArtifactRole;
}

/** A path segment the registry could have produced: no separator, no dot segment, no edge whitespace. */
function requireSegment(value: string, name: string): string {
  const v = value.normalize('NFC');
  if (v.includes('/') || v.includes('\\') || v === '.' || v === '..' || v !== v.trim()) {
    throw new ArtifactDescribeError(`${name} '${v}' is not a single path segment (no '/', no '\\', not '.' or '..', no leading or trailing whitespace)`);
  }
  return v;
}

/**
 * The declaration for a registry definition version (D57 as amended by D71, D72):
 * `registry:<host>`, path `orgs/<org>/definitions/<type>/<name>@<version>` (so `https://<host>/<path>`
 * is the definition's page, and the org makes it unique: the registry is unique per org), and the
 * sha256 of the stored YAML bytes.
 */
export function describeRegistryArtifact(opts: DescribeRegistryArtifactOptions): ArtifactDeclaration {
  for (const name of ['org', 'type', 'name', 'version'] as const) requireString(opts?.[name], name);
  if (opts.host !== undefined) requireString(opts.host, 'host');
  if (typeof opts.yaml !== 'string' && !(opts.yaml instanceof Uint8Array)) throw new ArtifactDescribeError('yaml is required (the stored YAML, as a string or bytes)');
  if (opts.kind !== undefined) requireKind(opts.kind);
  const [org, type, name, version] = (['org', 'type', 'name', 'version'] as const).map((k) => requireSegment(opts[k], k));
  return {
    kind: opts.kind ?? 'definition',
    kindSource: opts.kindSource ?? 'harness',
    repo: registryRepo(opts.host ?? resolveRegistryHost()),
    path: `orgs/${org}/definitions/${type}/${name}@${version}`,
    hash: hashBytes(opts.yaml),
    role: opts.role ?? 'primary',
  };
}
