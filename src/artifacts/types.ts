/**
 * The artifact declaration as ops-api accepts it (effectiveness-analytics spec
 * v0.4.3 §4.2; ops-api `src/business-objects/run-artifact.ts`, migration 106).
 *
 * These are the wire types. They live in sdk-core, beside the functions that
 * fill them, so `@uluops/ops-sdk` (requests), `@uluops/core` (its submission
 * client) and the CLI (`ulu artifact describe`) share one definition. Type-only:
 * importing them pulls in none of `./artifacts`'s Node-only code.
 *
 * The server validates every canonical form and never rewrites one (a
 * non-canonical `repo` or `path` is a 400), so the shapes here and the values
 * `describeArtifact` produces must stay in step with that file.
 */

/** §4.1. `unknown` is not here: the server refuses it on new writes (it exists only for the §9 backfill). */
export const ARTIFACT_KINDS = ['spec', 'plan', 'code', 'test', 'docs', 'design', 'definition', 'data', 'config', 'analysis'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** D27: who chose the kind. `model` makes the stored kind `inferred`. */
export type ArtifactKindSource = 'caller' | 'harness' | 'model';
/** D14, D27: who named the predecessor. There is no `server` value. */
export type ArtifactRevisionOfSource = 'caller' | 'convention';
/** D17: `context` is read but not judged; `modified` is an executor's change. */
export type ArtifactRole = 'primary' | 'context' | 'modified';
/** D58: what an agent instance did. Only `review` instances take the run-level list as their default. */
export type StageRole = 'review' | 'support' | 'execute' | 'generate';
/** D51. Absent means `organic`. */
export type RunPurpose = 'organic' | 'validation';
export type ArtifactProvenance = 'declared' | 'inferred';

/**
 * One declared artifact, on a run (`artifacts[]`) or an agent instance
 * (`agents[].artifacts[]`). The server's object is strict: an extra key is a 400.
 *
 * Exactly one of `hash` and `hashError` is set. `revisionOf` and
 * `revisionOfSource` travel together.
 */
export interface ArtifactDeclaration {
  kind: ArtifactKind;
  kindSource: ArtifactKindSource;
  /** Canonical (D28, D57): `host/owner/name`, `local:<64 hex>` or `registry:<host>`. */
  repo: string;
  /** Repo-relative, `/`-separated, NFC. For a registry artifact, the org URL path `orgs/<org>/definitions/<type>/<name>@<version>` (from 0.22.0; build it with `describeRegistryArtifact`, never by hand). */
  path: string;
  /** `sha256:<64 hex>` (a file, or registry YAML) or `tree:<64 hex>` (a directory). The revision at spawn (D15). */
  hash?: string | null;
  /** Why `hash` is null: the target was missing, unreadable or too large at spawn. */
  hashError?: string | null;
  /** The predecessor's repo-relative path (D14), in the same repo. */
  revisionOf?: string | null;
  revisionOfSource?: ArtifactRevisionOfSource | null;
  role: ArtifactRole;
}

/**
 * An artifact as the API reads it back (`GET /runs/project/:id/details`) and
 * previews it (`POST /runs/validate`): every wire field, absent ones as null,
 * plus the two provenances the server derives.
 *
 * `kind` may be `unknown`, and `kindSource`, `repo` and `path` may be null, only
 * on a §9 backfilled row (`kindProvenance: inferred`, no path, no hash).
 */
export interface ArtifactRead {
  kind: ArtifactKind | 'unknown';
  kindSource: ArtifactKindSource | null;
  kindProvenance: ArtifactProvenance;
  repo: string | null;
  path: string | null;
  hash: string | null;
  hashError: string | null;
  revisionOf: string | null;
  revisionOfSource: ArtifactRevisionOfSource | null;
  linkProvenance: ArtifactProvenance | null;
  role: ArtifactRole;
}
