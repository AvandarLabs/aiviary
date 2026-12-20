import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_HOME_DIR, EVAL_PATH } from "../../barePi/barePi.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import {
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  getExpectedOrderedResources,
} from "../schemas.ts";
import type {
  ArgvToken,
  Attempt,
  CalibrationLabel,
  Campaign,
  Resource,
  Summary,
} from "../schemas.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute repository root resolved from this test directory. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Deterministic 64-hex fixture string A. */
export const HEX_A = "a".repeat(64);

/** Deterministic 64-hex fixture string B. */
export const HEX_B = "b".repeat(64);

/** Deterministic 64-hex fixture string C. */
export const HEX_C = "c".repeat(64);

/** Deterministic 64-hex fixture string D. */
export const HEX_D = "d".repeat(64);

/** Deterministic sha256 digest fixture A. */
export const DIG_A = `sha256:${HEX_A}`;

/** Deterministic sha256 digest fixture B. */
export const DIG_B = `sha256:${HEX_B}`;

/** Synthetic isolated config token used for leak-rejection tests. */
export const ISOLATED_TOKEN = `.pi-isolated-${"0123456789abcdef".repeat(2)}`;

const BASE_CAMPAIGN: Campaign = {
  schemaVersion: 1,
  runId: "run-20261219a",
  revision: "1".repeat(40),
  cleanInputHashes: {
    bareManifest: HEX_A,
    legacyManifest: HEX_B,
    comparisonManifest: HEX_C,
    bareGolden: HEX_A,
    legacyGolden: HEX_B,
    fixturesManifest: HEX_C,
    outerTasksManifest: HEX_A,
    scheduleManifest: HEX_B,
    evidenceManifest: HEX_C,
    tooling: HEX_D,
  },
  machineClass: "apple-silicon-arm64",
  os: "darwin",
  arch: "arm64",
  versions: {
    node: "24.19.0",
    evalNode: "26.15.0",
    pnpm: "10.30.3",
    uv: "0.9.5",
    smevals: "0.2.0",
    harbor: "0.30.0",
    pi: "1.8.0",
    piVcc: "0.13.1",
    ollamaServer: "0.40.21",
    ollamaClient: "0.40.23",
    docker: "29.5.2",
  },
  digests: {
    platform: DIG_A,
    innerImage: DIG_A,
    supervisorImage: DIG_B,
    outerImages: {
      "constraints-scheduling": DIG_A,
      "log-summary-date-ranges": DIG_A,
      "multi-source-data-merger": DIG_A,
    },
    model: DIG_B,
  },
  configuredContext: 131072,
  activeContext: 131072,
  outputLimit: 32768,
  contractId: HEX_A,
  scheduleId: HEX_B,
  calibrationId: HEX_C,
  gates: {
    L1: "passed",
    L2: "passed",
    L3: "pending",
    L4: "pending",
    L5: "pending",
  },
  logicalRoots: {
    inputs: "$INPUTS",
    scratch: "$SCRATCH",
    campaign: "$CAMPAIGN",
  },
};

/** Builds a valid minimal `Campaign` evidence record. */
export function makeCampaign(): Campaign {
  return structuredClone(BASE_CAMPAIGN);
}

/** Builds a valid `Summary` evidence record. */
export function makeSummary(): Summary {
  return {
    schemaVersion: 1,
    runId: "run-20261219a",
    contractId: HEX_A,
    scheduleId: HEX_B,
    complete: false,
    completedPairs: 1,
    expectedPairs: 11,
    summarySha256: HEX_D,
    reasonCodes: ["pair_incomplete"],
  };
}

/** Options accepted by `makeResource`. */
export type MakeResourceOptions = {
  arm?: "bare-pi" | "magpie-legacy";
  calibrationLabel?: CalibrationLabel;
  calibrationStep?: number;
  directProbe?: boolean;
};

/** Builds controlled container environment fixture for `Resource`. */
function _buildControlledEnv(): Resource["controlledEnv"] {
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  return {
    HOME: `${launch}/home`,
    USERPROFILE: `${launch}/home`,
    XDG_CONFIG_HOME: `${launch}/xdg/config`,
    XDG_CACHE_HOME: `${launch}/xdg/cache`,
    XDG_DATA_HOME: `${launch}/xdg/data`,
    XDG_STATE_HOME: `${launch}/xdg/state`,
    TMPDIR: `${launch}/tmp`,
    TMP: `${launch}/tmp`,
    TEMP: `${launch}/tmp`,
    PI_CODING_AGENT_DIR: `${launch}/agent`,
    PI_PACKAGE_DIR: `${launch}/package`,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PATH: EVAL_PATH,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
}

const RESOURCE_DEFAULTS: Pick<
  Resource,
  | "emptySets"
  | "effectiveProvider"
  | "effectiveRequestDefaults"
  | "omittedRequestFields"
  | "toolFingerprints"
  | "sectionFingerprints"
  | "resourceByteCounts"
> = {
  emptySets: {
    skills: [],
    promptTemplates: [],
    mcp: [],
    extraPlugins: [],
    projectInstructions: [],
    personalInstructions: [],
  },
  effectiveProvider: {
    provider: "ollama",
    api: "openai-completions",
    baseUrl: "http://localhost:11434/v1",
    model: "inkling-2-mini-128k",
    maxTokensField: "max_tokens",
    contextWindow: 131072,
    maxTokens: 32768,
  },
  effectiveRequestDefaults: {
    model: "inkling-2-mini-128k",
    stream: true,
    streamIncludeUsage: true,
    store: false,
    maxTokens: 32768,
  },
  omittedRequestFields: ["temperature", "seed", "top_p"],
  toolFingerprints: [{ name: "read", sha256: HEX_A, bytes: 684 }],
  sectionFingerprints: [{ name: "preamble", sha256: HEX_B, bytes: 126 }],
  resourceByteCounts: {
    systemPromptBytes: 2148,
    toolsTotalBytes: 2836,
    addendumBytes: 0,
    totalBytes: 4984,
  },
};

/** Builds static provider, request, and fingerprint defaults for `Resource`. */
function _buildResourceDefaults(): typeof RESOURCE_DEFAULTS {
  return structuredClone(RESOURCE_DEFAULTS);
}

/** Builds a valid `Resource` record for bare-pi, legacy, or a probe step. */
export function makeResource(
  options: Readonly<MakeResourceOptions> = {},
): Resource {
  const arm = options.arm ?? "bare-pi";
  const calibrationLabel = options.calibrationLabel ?? "bare";
  const calibrationStep = options.calibrationStep ?? 0;
  const effectiveLabel =
    calibrationLabel === "arm-final"
      ? arm === "bare-pi"
        ? "bare"
        : "addendum"
      : calibrationLabel;
  const childArgv = buildCalibrationChildArgv(effectiveLabel);
  const wrapperArgv: ArgvToken[] =
    options.directProbe === true
      ? [...childArgv]
      : (buildAllowedWrapperArgv({ arm, calibrationLabel })[0] ?? []);
  const orderedResources = getExpectedOrderedResources(effectiveLabel).map(
    (entry, index) => {
      return { ...entry, order: index + 1, sha256: HEX_A };
    },
  );
  return {
    schemaVersion: 1,
    arm,
    configId: HEX_A,
    wrapperArgv,
    childArgv,
    controlledEnv: _buildControlledEnv(),
    orderedResources,
    ..._buildResourceDefaults(),
    initialServerTokens: { status: "observed", value: 900 },
    calibrationStep,
    calibrationLabel,
    signedCalibrationDeltas: {
      bytes: { status: "observed", value: 0 },
      serverTokens: { status: "observed", value: 0 },
    },
  };
}

/** Builds an observed non-negative integer counter. */
function _obs(value: number): { status: "observed"; value: number } {
  return { status: "observed", value };
}

/** Builds the `Execution` section of a test `Attempt` fixture. */
function _buildAttemptExecution(
  mode: "complete" | "failed" | "incomplete",
): Attempt["execution"] {
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  const isIncomplete = mode === "incomplete";
  return {
    exitCode: isIncomplete ? null : 0,
    signal: isIncomplete ? "SIGKILL" : null,
    supervisorTimeout: isIncomplete,
    nativeTimeout: false,
    terminalReason: isIncomplete ? "supervisor_timeout" : "normal_stop",
    turns: _obs(2),
    requestedCalls: _obs(1),
    callStarts: _obs(1),
    callFailures: _obs(0),
    errors: _obs(0),
    guardEvents: _obs(0),
    editEvents: _obs(1),
    compactionEvents: _obs(0),
    requests: _obs(2),
    firstPromptTokens: isIncomplete ? unk : _obs(1050),
    inputTokens: isIncomplete ? unk : _obs(2100),
    cacheReadTokens: isIncomplete ? unk : _obs(800),
    cacheWriteTokens: isIncomplete ? unk : _obs(0),
    outputTokens: isIncomplete ? unk : _obs(250),
    interruptedRequests: _obs(isIncomplete ? 1 : 0),
    drainedRequests: _obs(0),
    deliveredBytes: _obs(512),
    counterSource: isIncomplete ? "none" : "relay_and_pi",
    coverage: isIncomplete ? "partial" : "complete",
  };
}

/** Builds the `Grade` section of a test `Attempt` fixture. */
function _buildAttemptGrade(
  mode: "complete" | "failed" | "incomplete",
): Attempt["grade"] {
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  const isComplete = mode === "complete";
  const isFailed = mode === "failed";
  const isIncomplete = mode === "incomplete";
  return {
    nativeRunId: "smevals-run-0001",
    nativeGradeOrTrialId: isIncomplete ? null : "grade-default-0001",
    collected: isIncomplete ? unk : _obs(5),
    passed: isComplete ? _obs(5) : isFailed ? _obs(3) : unk,
    failed: isComplete ? _obs(0) : isFailed ? _obs(2) : unk,
    verifierStatus: isComplete ? "passed" : isFailed ? "failed" : "missing",
    outcome: isComplete ? "pass" : isFailed ? "fail" : "incomplete",
    reward: isComplete ? 1 : isFailed ? 0 : null,
    timedPass: isComplete,
    successAfterTimeout: false,
    complete: !isIncomplete,
    reasonCodes: isComplete
      ? ["ok"]
      : isFailed
        ? ["task_failed"]
        : ["missing_grade"],
  };
}

/** Builds a valid `Attempt` record for the given outcome mode. */
export function makeAttempt(
  mode: "complete" | "failed" | "incomplete",
): Attempt {
  const slot =
    buildSchedule(HEX_A)[mode === "complete" ? 0 : mode === "failed" ? 1 : 2];
  if (slot === undefined) {
    throw new Error("missing slot");
  }
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  const isIncomplete = mode === "incomplete";
  return {
    schemaVersion: 1,
    campaignId: "run-20261219a",
    slot,
    attemptGroup: 1,
    valid: !isIncomplete,
    invalidationReasons: isIncomplete ? ["drain_failed"] : [],
    fixtureOrInstructionHash: DIG_A,
    verifierHash: DIG_B,
    configId: HEX_A,
    actualOrder: slot.order,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T05:00:00.000Z",
    elapsedMs: mode === "failed" ? 12000 : 8500,
    terminationLatencyMs: isIncomplete ? unk : _obs(15),
    taskBytes: 420,
    firstRequestFingerprints: isIncomplete
      ? unk
      : {
          systemPromptSha256: HEX_A,
          systemPromptBytes: 2148,
          toolsSha256: HEX_B,
          toolsBytes: 2836,
        },
    pairedOverheadInputs: {
      calibrationStepBytes: _obs(4984),
      firstPromptTokens: isIncomplete ? unk : _obs(1050),
      taskBytes: 420,
    },
    execution: _buildAttemptExecution(mode),
    grade: _buildAttemptGrade(mode),
  };
}

/** Captures error text from a rejected promise. */
export async function expectRejectMessage(
  promise: Promise<unknown>,
): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected promise to reject.");
}
