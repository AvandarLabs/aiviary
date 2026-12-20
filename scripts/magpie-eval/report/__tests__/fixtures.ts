import { EVAL_HOME_DIR, EVAL_PATH } from "../../barePi/barePi.ts";
import {
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  getExpectedOrderedResources,
} from "../../evidence/schemas.ts";
import type {
  ArgvToken,
  Attempt,
  Campaign,
  ObservedCount,
  Resource,
} from "../../evidence/schemas.ts";
import {
  buildSchedule,
  loadScheduleManifest,
} from "../../schedule/schedule.ts";
import type { Slot } from "../../schedule/schedule.ts";

/** Deterministic contract ID fixture. */
export const CONTRACT_ID = "a".repeat(64);

/** Deterministic bare-pi configId fixture. */
export const BARE_CONFIG_ID = "1".repeat(64);

/** Deterministic magpie-legacy configId fixture. */
export const LEGACY_CONFIG_ID = "2".repeat(64);

/** Deterministic 64-hex string C. */
export const HEX_C = "c".repeat(64);

/** Deterministic sha256 digest A. */
export const DIG_A = `sha256:${"a".repeat(64)}`;

/** Deterministic sha256 digest B. */
export const DIG_B = `sha256:${"b".repeat(64)}`;

/** Canonical schedule manifest loaded from the repo. */
export const SCHEDULE_MANIFEST = loadScheduleManifest();

/** All 22 scheduled slots for `CONTRACT_ID`. */
export const ALL_SLOTS = buildSchedule(CONTRACT_ID);

/** Options for building a synthetic test `Attempt` row. */
export type AttemptSpec = {
  slot: Slot;
  outcome:
    | "pass"
    | "fail"
    | "timeout_reward_1"
    | "guard_abort"
    | "interrupted_incomplete";
  elapsedMs?: number;
  requestedCalls?: number;
  outputTokens?: number;
  attemptGroup?: number;
  actualOrder?: number;
  campaignId?: string;
  configId?: string;
  fixtureOrInstructionHash?: string;
  verifierHash?: string;
  taskBytes?: number;
  valid?: boolean;
};

/** Builds an observed non-negative integer diagnostic count. */
export function obs(value: number): ObservedCount {
  return { status: "observed", value };
}

const BASE_CAMPAIGN: Campaign = {
  schemaVersion: 1,
  runId: "run-rep2026a",
  revision: "1".repeat(40),
  cleanInputHashes: {
    bareManifest: CONTRACT_ID,
    legacyManifest: BARE_CONFIG_ID,
    comparisonManifest: LEGACY_CONFIG_ID,
    bareGolden: CONTRACT_ID,
    legacyGolden: BARE_CONFIG_ID,
    fixturesManifest: HEX_C,
    outerTasksManifest: CONTRACT_ID,
    scheduleManifest: SCHEDULE_MANIFEST.scheduleId,
    evidenceManifest: HEX_C,
    tooling: HEX_C,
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
  contractId: CONTRACT_ID,
  scheduleId: SCHEDULE_MANIFEST.scheduleId,
  calibrationId: HEX_C,
  gates: {
    L1: "passed",
    L2: "passed",
    L3: "passed",
    L4: "passed",
    L5: "pending",
  },
  logicalRoots: {
    inputs: "$INPUTS",
    scratch: "$SCRATCH",
    campaign: "$CAMPAIGN",
  },
};

/** Builds a valid sanitized `Campaign` fixture aligned with the schedule. */
export function makeCampaign(overrides: Partial<Campaign> = {}): Campaign {
  return { ...structuredClone(BASE_CAMPAIGN), ...overrides };
}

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

const STATIC_RESOURCE_FIELDS = {
  emptySets: {
    skills: [] as [],
    promptTemplates: [] as [],
    mcp: [] as [],
    extraPlugins: [] as [],
    projectInstructions: [] as [],
    personalInstructions: [] as [],
  },
  effectiveProvider: {
    provider: "ollama" as const,
    api: "openai-completions" as const,
    baseUrl: "http://localhost:11434/v1" as const,
    model: "inkling-2-mini-128k" as const,
    maxTokensField: "max_tokens" as const,
    contextWindow: 131072 as const,
    maxTokens: 32768 as const,
  },
  effectiveRequestDefaults: {
    model: "inkling-2-mini-128k" as const,
    stream: true as const,
    streamIncludeUsage: true as const,
    store: false as const,
    maxTokens: 32768 as const,
  },
  omittedRequestFields: [
    "temperature",
    "seed",
    "top_p",
  ] as Resource["omittedRequestFields"],
  toolFingerprints: [
    { name: "read" as const, sha256: CONTRACT_ID, bytes: 684 },
  ],
  sectionFingerprints: [
    { name: "preamble" as const, sha256: HEX_C, bytes: 126 },
  ],
};

/** Builds one arm `Resource` record for report tests. */
function _buildArmResource(arm: "bare-pi" | "magpie-legacy"): Resource {
  const label = arm === "bare-pi" ? "bare" : "addendum";
  const childArgv = buildCalibrationChildArgv(label);
  const wrapperArgv: ArgvToken[] =
    buildAllowedWrapperArgv({ arm, calibrationLabel: label })[0] ?? [];
  const orderedResources = getExpectedOrderedResources(label).map(
    (entry, index) => {
      return { ...entry, order: index + 1, sha256: CONTRACT_ID };
    },
  );
  return {
    schemaVersion: 1,
    arm,
    configId: arm === "bare-pi" ? BARE_CONFIG_ID : LEGACY_CONFIG_ID,
    wrapperArgv,
    childArgv,
    controlledEnv: _buildControlledEnv(),
    orderedResources,
    ...structuredClone(STATIC_RESOURCE_FIELDS),
    resourceByteCounts: {
      systemPromptBytes: 2148,
      toolsTotalBytes: 2836,
      addendumBytes: arm === "bare-pi" ? 0 : 400,
      totalBytes: arm === "bare-pi" ? 4984 : 5384,
    },
    initialServerTokens: obs(arm === "bare-pi" ? 900 : 1020),
    calibrationStep: arm === "bare-pi" ? 0 : 7,
    calibrationLabel: label,
    signedCalibrationDeltas: {
      bytes: obs(arm === "bare-pi" ? 0 : 400),
      serverTokens: obs(arm === "bare-pi" ? 0 : 120),
    },
  };
}

/** Builds minimal valid `Resource[]` binding arm A and arm B config IDs. */
export function makeResources(): Resource[] {
  return [_buildArmResource("bare-pi"), _buildArmResource("magpie-legacy")];
}

/** Builds the `Execution` section for a synthetic report test `Attempt`. */
function _buildExecution(spec: Readonly<AttemptSpec>): Attempt["execution"] {
  const isTimeout = spec.outcome === "timeout_reward_1";
  const isGuard = spec.outcome === "guard_abort";
  const isIncomplete = spec.outcome === "interrupted_incomplete";
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  const requestedCalls = spec.requestedCalls ?? 3;
  const outputTokens = spec.outputTokens ?? 200;
  return {
    exitCode: isIncomplete || isTimeout ? null : 0,
    signal: isIncomplete || isTimeout ? "SIGKILL" : null,
    supervisorTimeout: isTimeout || isIncomplete,
    nativeTimeout: false,
    terminalReason: isIncomplete
      ? "drain_timeout"
      : isTimeout
        ? "supervisor_timeout"
        : isGuard
          ? "guard_abort"
          : "normal_stop",
    turns: obs(2),
    requestedCalls: isIncomplete ? unk : obs(requestedCalls),
    callStarts: isIncomplete ? unk : obs(requestedCalls),
    callFailures: obs(0),
    errors: obs(isGuard ? 1 : 0),
    guardEvents: obs(isGuard ? 1 : 0),
    editEvents: obs(1),
    compactionEvents: obs(0),
    requests: obs(2),
    firstPromptTokens: isIncomplete ? unk : obs(950),
    inputTokens: isIncomplete ? unk : obs(1900),
    cacheReadTokens: isIncomplete ? unk : obs(500),
    cacheWriteTokens: isIncomplete ? unk : obs(0),
    outputTokens: isIncomplete ? unk : obs(outputTokens),
    interruptedRequests: obs(isTimeout || isIncomplete ? 1 : 0),
    drainedRequests: obs(isTimeout ? 1 : 0),
    deliveredBytes: obs(512),
    counterSource: isIncomplete ? "none" : "relay_and_pi",
    coverage: isIncomplete ? "partial" : "complete",
  };
}

/** Builds the `Grade` section for a synthetic report test `Attempt`. */
function _buildGrade(spec: Readonly<AttemptSpec>): Attempt["grade"] {
  const { slot, outcome } = spec;
  const isPass = outcome === "pass";
  const isTimeout = outcome === "timeout_reward_1";
  const isGuard = outcome === "guard_abort";
  const isIncomplete = outcome === "interrupted_incomplete";
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  return {
    nativeRunId: slot.tier === "inner" ? "smevals-run-0001" : "harbor-job-0001",
    nativeGradeOrTrialId: isIncomplete
      ? null
      : slot.tier === "inner"
        ? "grade-def-0001"
        : "trial-out-0001",
    collected: isIncomplete ? unk : obs(5),
    passed: isIncomplete ? unk : obs(isPass || isTimeout ? 5 : 2),
    failed: isIncomplete ? unk : obs(isPass || isTimeout ? 0 : 3),
    verifierStatus: isIncomplete
      ? "missing"
      : isPass || isTimeout
        ? "passed"
        : "failed",
    outcome: isIncomplete
      ? "incomplete"
      : isPass || isTimeout
        ? "pass"
        : "fail",
    reward: isIncomplete ? null : isPass || isTimeout ? 1 : 0,
    timedPass: isPass,
    successAfterTimeout: isTimeout,
    complete: !isIncomplete,
    reasonCodes: isIncomplete
      ? ["drain_failed"]
      : isPass
        ? ["ok"]
        : isTimeout
          ? ["supervisor_timeout"]
          : isGuard
            ? ["guard_abort"]
            : ["task_failed"],
  };
}

/** Builds one validated `Attempt` fixture row for report/bootstrap tests. */
export function makeAttempt(spec: Readonly<AttemptSpec>): Attempt {
  const { slot, outcome } = spec;
  const isTimeout = outcome === "timeout_reward_1";
  const isIncomplete = outcome === "interrupted_incomplete";
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  const elapsedMs =
    spec.elapsedMs ?? (isTimeout ? slot.agentSeconds * 1000 : 500);
  return {
    schemaVersion: 1,
    campaignId: spec.campaignId ?? "run-rep2026a",
    slot,
    attemptGroup: spec.attemptGroup ?? 1,
    valid: spec.valid ?? !isIncomplete,
    invalidationReasons: isIncomplete ? ["drain_failed"] : [],
    fixtureOrInstructionHash: spec.fixtureOrInstructionHash ?? DIG_A,
    verifierHash: spec.verifierHash ?? DIG_B,
    configId:
      spec.configId ??
      (slot.arm === "bare-pi" ? BARE_CONFIG_ID : LEGACY_CONFIG_ID),
    actualOrder: spec.actualOrder ?? slot.order,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T05:00:00.000Z",
    elapsedMs,
    terminationLatencyMs: isIncomplete ? unk : obs(12),
    taskBytes: spec.taskBytes ?? 320,
    firstRequestFingerprints: isIncomplete
      ? unk
      : {
          systemPromptSha256: CONTRACT_ID,
          systemPromptBytes: 2148,
          toolsSha256: HEX_C,
          toolsBytes: 2836,
        },
    pairedOverheadInputs: {
      calibrationStepBytes: obs(slot.arm === "bare-pi" ? 4984 : 5384),
      firstPromptTokens: isIncomplete ? unk : obs(950),
      taskBytes: spec.taskBytes ?? 320,
    },
    execution: _buildExecution(spec),
    grade: _buildGrade(spec),
  };
}

/** Finds both scheduled slots for `pairId`. */
export function slotsForPair(pairId: string): [Slot, Slot] {
  const matched = ALL_SLOTS.filter((slot) => {
    return slot.pairId === pairId;
  });
  if (matched.length !== 2) {
    throw new Error(`Expected 2 slots for ${pairId}`);
  }
  return [matched[0]!, matched[1]!];
}

/** Builds a full 11-pair (22-slot) attempt set with per-slot overrides. */
export function buildFullCampaignAttempts(
  choose: (slot: Slot) => Omit<AttemptSpec, "slot">,
): Attempt[] {
  return ALL_SLOTS.map((slot) => {
    return makeAttempt({ slot, ...choose(slot) });
  });
}
