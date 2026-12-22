import type { BigIntStats } from "node:fs";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type { DecimalFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";

/** Validated Git root paths and admin directory identities bound to a scan. */
export type PlanTreeGitBinding = {
  topLevel: string;
  gitDir: string;
  gitCommonDir: string;
  identities: DecimalFileIdentity[];
};

/** Sorted whole eligible path listing bounded to 16 KiB UTF-8 with counts. */
export type EligiblePathListing = {
  paths: string[];
  omittedCount: number;
  excludedCount: number;
  totalCount: number;
  byteLength: number;
};

/**
 * Immutable workspace tree binding produced by `scanPlanTree` for pinning,
 * persistence, revalidation, and bounded prompt path listing.
 */
export type TreeBinding = {
  runId: string;
  cwd: string;
  cwdIdentity: DecimalFileIdentity;
  sourceMode: "git" | "plain";
  declarationDigest: string;
  git: PlanTreeGitBinding | undefined;
  digest: string;
  initialPaths: string[];
  presentPaths: string[];
  omissions: Record<string, number>;
  pathListing: EligiblePathListing;
};

/** Options for constructing a validated read-only planning `WorkspaceScope`. */
export type CreatePlanningScopeOptions = {
  cwd: string;
  home?: string;
  create: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  userHome?: string;
  gitEnv?: Readonly<Record<string, string>>;
};

/** Options for one read-only planning workspace tree scan. */
export type ScanPlanTreeOptions = {
  scope: WorkspaceScope;
  runId: string;
  declarationDigest: string;
  retainedPaths?: ReadonlySet<string> | readonly string[];
  gitEnv?: Record<string, string>;
};

/** Options for validating planned file targets against a live scope. */
export type AssertPlanTargetsOptions = {
  scope: WorkspaceScope;
  files: readonly string[];
  gitEnv?: Record<string, string>;
};

/** Result of walking existing ancestor prefixes for a requested bird home. */
export type ExistingPrefixScan = {
  deepestExistingPath: string;
  deepestExistingStats: BigIntStats;
  lastExistingIndex: number;
  missingSegments: string[];
};

/** Verified existing bird-home prefix state plus candidate canonical path. */
export type InspectedHomePrefix = {
  canonicalExistingPrefix: string;
  missingSegments: string[];
  candidateCanonicalHome: string;
  existingHomeIdentity: FileIdentity | undefined;
  existingPrefixIdentities: FileIdentity[];
};
