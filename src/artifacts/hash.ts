/**
 * Spawn hashes (effectiveness-analytics spec v0.4.3 §4.2, D15, D44, D57).
 *
 * `hash` is the revision of the artifact at the moment an agent instance
 * starts. It is computed here, by the client, before the instance runs: never
 * by the model, never by the server. Three forms coexist, so the string
 * carries its algorithm:
 *
 * - a file, in or out of git: `sha256:<hex>` of its bytes;
 * - a directory, in or out of git: `tree:<hex>` (below);
 * - a registry definition version: `sha256:<hex>` of the stored YAML bytes,
 *   raw. This is NOT `computeHash` from `../utils/hash.ts`, which normalizes
 *   YAML before hashing and is the registry's content address. Two different
 *   rules, not interchangeable.
 *
 * The `tree:` form (D44). The sha256 of a manifest with one entry per regular
 * file under the directory: the file's NFC repo-relative path, a NUL, the
 * lower-case hex sha256 of its bytes, a NUL. Entries are sorted by the UTF-8
 * bytes of the path. Symlinks are skipped, as are entries named `.git`,
 * `node_modules` or `dist` at any depth (a worktree's `.git` is a file, and is
 * skipped too). Nothing else is ignored: no `.gitignore` reading, so untracked
 * build output under another name changes the hash. That is the spec's fixed
 * list, kept so the hash does not depend on git configuration (D57's reason
 * for withdrawing the `git:` forms).
 *
 * Paths are repo-relative, not directory-relative, so the same files under a
 * different directory name hash differently. That matches `path`, which also
 * changes on a rename.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Entry names skipped at any depth of a `tree:` walk. */
export const TREE_IGNORED_NAMES: readonly string[] = ['.git', 'node_modules', 'dist'];
/** A `tree:` walk refuses above this many files (the "too large" case: `hashError`). Chosen bound, not from the spec. */
export const TREE_MAX_FILES = 100_000;

/** A hash that could not be computed. Its message is what goes in `hashError`. */
export class ArtifactHashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactHashError';
  }
}

function hexOfStream(file: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => h.update(chunk))
      .on('error', reject)
      .on('end', () => resolvePromise(h.digest('hex')));
  });
}

/** `sha256:` of bytes already in memory (registry YAML as stored). */
export function hashBytes(bytes: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** `sha256:` of a file's bytes, streamed. */
export async function hashFile(file: string): Promise<string> {
  return `sha256:${await hexOfStream(file)}`;
}

/** The repository root as a `path` (D65): the whole checkout, hashed as `tree:`. */
export const REPO_ROOT_PATH = '.';

/** Repo-relative, `/`-separated, NFC; the root itself is `.` (D65). A path outside `root` starts with `../`. */
export function toRepoPath(root: string, abs: string): string {
  const rel = relative(root, abs).split(sep).join('/').normalize('NFC');
  return rel.length === 0 ? REPO_ROOT_PATH : rel;
}

/**
 * `tree:` hash of a directory. `root` is the repository root the manifest's
 * paths are relative to (`locateRepo`); `dir` must be inside it.
 */
export async function hashTree(root: string, dir: string): Promise<string> {
  const entries: Array<{ path: Buffer; hex: string }> = [];
  const walk = async (current: string): Promise<void> => {
    const names = await readdir(current);
    for (const name of names) {
      if (TREE_IGNORED_NAMES.includes(name)) continue;
      const abs = join(current, name);
      const st = await lstat(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(abs);
      } else if (st.isFile()) {
        if (entries.length >= TREE_MAX_FILES) throw new ArtifactHashError(`directory holds more than ${String(TREE_MAX_FILES)} files`);
        entries.push({ path: Buffer.from(toRepoPath(root, abs), 'utf8'), hex: await hexOfStream(abs) });
      }
    }
  };
  await walk(dir);
  entries.sort((a, b) => Buffer.compare(a.path, b.path));
  const h = createHash('sha256');
  for (const e of entries) {
    h.update(e.path);
    h.update('\0');
    h.update(e.hex);
    h.update('\0');
  }
  return `tree:${h.digest('hex')}`;
}
