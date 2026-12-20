import { z } from "zod";
import {
  DIGEST_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  GIT_SHA_SCHEMA,
  RUN_ID_SCHEMA,
  SEMVER_SCHEMA,
  SHA256_SCHEMA,
  UNKNOWN_OBSERVATION_SCHEMA,
} from "./baseSchemas.ts";

const GATE_STATUS_SCHEMA = z.enum(["pending", "passed", "failed", "blocked"]);
const MACHINE_CLASS_SCHEMA = z.enum([
  "apple-silicon-arm64",
  "linux-x86_64",
  "linux-arm64",
  "darwin-x86_64",
  "unknown-class",
]);
const OS_SCHEMA = z.enum(["darwin", "linux"]);
const ARCH_SCHEMA = z.enum(["arm64", "x64"]);

/**
 * Strict per-campaign source SHA-256 hashes (separate from immutable arm
 * hashes).
 */
export const CAMPAIGN_SOURCE_HASHES_SCHEMA = z.strictObject({
  schedule: SHA256_SCHEMA,
  calibration: SHA256_SCHEMA,
  reducer: SHA256_SCHEMA,
  evidenceSchemas: SHA256_SCHEMA,
  reproductionTemplates: SHA256_SCHEMA,
  adapter: SHA256_SCHEMA,
});

/** Strict version 1 `Campaign` schema (`campaign.json`). */
export const CAMPAIGN_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  runId: RUN_ID_SCHEMA,
  revision: GIT_SHA_SCHEMA,
  cleanInputHashes: z.strictObject({
    bareManifest: SHA256_SCHEMA,
    legacyManifest: SHA256_SCHEMA,
    comparisonManifest: SHA256_SCHEMA,
    bareGolden: SHA256_SCHEMA,
    legacyGolden: SHA256_SCHEMA,
    fixturesManifest: SHA256_SCHEMA,
    outerTasksManifest: SHA256_SCHEMA,
    scheduleManifest: SHA256_SCHEMA,
    evidenceManifest: SHA256_SCHEMA,
    tooling: SHA256_SCHEMA,
  }),
  sourceHashes: CAMPAIGN_SOURCE_HASHES_SCHEMA.optional(),
  machineClass: MACHINE_CLASS_SCHEMA,
  os: OS_SCHEMA,
  arch: ARCH_SCHEMA,
  versions: z.strictObject({
    node: SEMVER_SCHEMA,
    evalNode: SEMVER_SCHEMA,
    pnpm: SEMVER_SCHEMA,
    uv: SEMVER_SCHEMA,
    smevals: SEMVER_SCHEMA,
    harbor: SEMVER_SCHEMA,
    pi: SEMVER_SCHEMA,
    piVcc: SEMVER_SCHEMA,
    ollamaServer: SEMVER_SCHEMA,
    ollamaClient: SEMVER_SCHEMA,
    docker: SEMVER_SCHEMA,
  }),
  digests: z.strictObject({
    platform: DIGEST_SCHEMA,
    innerImage: DIGEST_SCHEMA,
    supervisorImage: DIGEST_SCHEMA,
    outerImages: z.strictObject({
      "constraints-scheduling": DIGEST_SCHEMA,
      "log-summary-date-ranges": DIGEST_SCHEMA,
      "multi-source-data-merger": DIGEST_SCHEMA,
    }),
    model: DIGEST_SCHEMA,
  }),
  configuredContext: z.number().int().min(1024).max(1_048_576),
  activeContext: z.union([
    z.number().int().min(1024).max(1_048_576),
    UNKNOWN_OBSERVATION_SCHEMA,
  ]),
  outputLimit: z.number().int().min(1).max(262_144),
  contractId: SHA256_SCHEMA,
  scheduleId: SHA256_SCHEMA,
  calibrationId: z.union([
    SHA256_SCHEMA,
    z.strictObject({ status: z.literal("pending") }),
  ]),
  gates: z.strictObject({
    L1: GATE_STATUS_SCHEMA,
    L2: GATE_STATUS_SCHEMA,
    L3: GATE_STATUS_SCHEMA,
    L4: GATE_STATUS_SCHEMA,
    L5: GATE_STATUS_SCHEMA,
  }),
  logicalRoots: z.strictObject({
    inputs: z.literal("$INPUTS"),
    scratch: z.literal("$SCRATCH"),
    campaign: z.literal("$CAMPAIGN"),
  }),
});

/** Validated `Campaign` record. */
export type Campaign = z.infer<typeof CAMPAIGN_SCHEMA>;
