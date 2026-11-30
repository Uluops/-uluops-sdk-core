/**
 * `@uluops/sdk-core/artifacts` — Node only.
 *
 * The shared functions every writer uses to declare what a run reviewed
 * (effectiveness-analytics spec v0.4.3 §4.2, D28, D44, D57; checklist P3-2).
 * Kept off the root export because it imports `node:child_process` and
 * `node:fs`, and sdk-core's root is also bundled for browsers (uluops-docs).
 * The wire types are type-only and safe to import anywhere.
 */

export { describeArtifact, describeRegistryArtifact, ArtifactDescribeError, type DescribeArtifactOptions, type DescribeRegistryArtifactOptions } from './describe.js';
export { canonicalRemote, locateRepo, localRepo, redactRemote, registryRepo, resolveRegistryHost, DEFAULT_REGISTRY_HOST, REGISTRY_HOST_ENV, RepoCanonicalizationError, type RepoLocation } from './repo.js';
export { hashBytes, hashFile, hashTree, toRepoPath, ArtifactHashError, REPO_ROOT_PATH, TREE_IGNORED_NAMES, TREE_MAX_FILES } from './hash.js';
export { conventionPredecessor, counterpartDir, parseVersionedName } from './revision.js';
export {
  ARTIFACT_KINDS,
  type ArtifactDeclaration,
  type ArtifactRead,
  type ArtifactKind,
  type ArtifactKindSource,
  type ArtifactRevisionOfSource,
  type ArtifactRole,
  type ArtifactProvenance,
  type StageRole,
  type RunPurpose,
} from './types.js';
