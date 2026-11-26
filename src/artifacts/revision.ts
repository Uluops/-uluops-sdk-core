/**
 * `revisionOf` from the versioned-filename convention (effectiveness-analytics
 * spec v0.4.3 §4.2, D14).
 *
 * A file named `<stem>-vMAJ_MIN_PATCH<ext>` revises the nearest lower version of
 * the same stem and extension, looked for in its own directory and in the
 * matching `drafts/` ↔ `completed/` directory (the spec tree moves a document
 * from one to the other when it ships). "Nearest lower" is by numeric version,
 * so `v0_10_0` follows `v0_9_3`. An equal version in the other directory is the
 * same document moved, not a predecessor, and is not returned.
 *
 * The link is `declared` (D27): the client read it from the convention. The
 * server never derives one.
 */

import { readdir } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';

const VERSIONED = /^(.*)-v(\d+)_(\d+)_(\d+)(\.[^.]+)?$/;

interface Versioned { stem: string; ext: string; version: [number, number, number] }

/** The convention's reading of a file name, or null when it carries no version. */
export function parseVersionedName(name: string): Versioned | null {
  const m = VERSIONED.exec(name);
  if (!m) return null;
  return { stem: m[1] as string, ext: m[5] ?? '', version: [Number(m[2]), Number(m[3]), Number(m[4])] };
}

function compare(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** `dir` with its last `drafts` segment swapped for `completed`, or vice versa; null when it has neither. */
export function counterpartDir(dir: string): string | null {
  const parts = dir.split(sep);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] === 'drafts' || parts[i] === 'completed') {
      const swapped = [...parts];
      swapped[i] = parts[i] === 'drafts' ? 'completed' : 'drafts';
      return swapped.join(sep);
    }
  }
  return null;
}

async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * The absolute path of `file`'s predecessor under the convention, or null.
 * `file` must be absolute.
 */
export async function conventionPredecessor(file: string): Promise<string | null> {
  const self = parseVersionedName(basename(file));
  if (!self) return null;
  const dirs = [dirname(file)];
  const other = counterpartDir(dirname(file));
  if (other !== null) dirs.push(other);
  let best: { abs: string; version: [number, number, number] } | null = null;
  for (const dir of dirs) {
    for (const name of await namesIn(dir)) {
      const v = parseVersionedName(name);
      if (!v || v.stem !== self.stem || v.ext !== self.ext) continue;
      if (compare(v.version, self.version) >= 0) continue;
      if (best === null || compare(v.version, best.version) > 0) best = { abs: join(dir, name), version: v.version };
    }
  }
  return best?.abs ?? null;
}
