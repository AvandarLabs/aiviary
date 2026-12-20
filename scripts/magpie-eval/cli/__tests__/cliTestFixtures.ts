import { EVAL_HOME_DIR, EVAL_PATH } from "../../barePi/barePi.ts";
import {
  getCalibrationIdFromResources,
  getConfigIdFromCalibrationStep,
} from "../../calibration/calibration.ts";
import type { CalibrationManifest } from "../../calibration/calibration.ts";
import type {
  ArgvToken,
  Attempt,
  Campaign,
  Resource,
} from "../../evidence/schemas.ts";
import type { Slot } from "../../schedule/schedule.ts";
import { DIG_A, DIG_B, HEX_C, obs } from "./cliTestHelpers.ts";
import type { RepoPins } from "./cliTestHelpers.ts";

/** Builds sterile controlled env base for synthetic CLI calibration steps. */
function _buildBaseEnv(): Resource["controlledEnv"] {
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

/** Builds one synthetic calibration resource row from a manifest step. */
function _buildResourceStep(
  stepSpec: CalibrationManifest["steps"][number],
  index: number,
  pins: Readonly<RepoPins>,
  baseEnv: Readonly<Resource["controlledEnv"]>,
): Resource {
  const { manifest } = pins;
  const controlledEnv: Resource["controlledEnv"] =
    stepSpec.label === "bare"
      ? { ...baseEnv }
      : {
          ...baseEnv,
          AIVIARY_BIRD_VERSION: manifest.legacyVersion,
          AIVIARY_BRAND_SHA256: manifest.brandEnvSha256,
        };
  const addendumBytes = stepSpec.label === "addendum" ? 400 : 0;
  const totalBytes = 4984 + addendumBytes;
  const prevTotalBytes = index === 0 ? totalBytes : 4984;
  const tokens = 900 + index * 10;
  const prevTokens = index === 0 ? tokens : 900 + (index - 1) * 10;
  return {
    schemaVersion: 1,
    arm: stepSpec.arm,
    configId: getConfigIdFromCalibrationStep(stepSpec, manifest),
    wrapperArgv: stepSpec.wrapperArgv as ArgvToken[],
    childArgv: stepSpec.childArgv as ArgvToken[],
    controlledEnv,
    orderedResources: stepSpec.orderedResources as Resource["orderedResources"],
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
    toolFingerprints: [{ name: "read", sha256: pins.commonId, bytes: 684 }],
    sectionFingerprints: [{ name: "preamble", sha256: HEX_C, bytes: 126 }],
    resourceByteCounts: {
      systemPromptBytes: 2148,
      toolsTotalBytes: 2836,
      addendumBytes,
      totalBytes,
    },
    initialServerTokens: obs(tokens),
    calibrationStep: stepSpec.step,
    calibrationLabel: stepSpec.label,
    signedCalibrationDeltas: {
      bytes: obs(index === 0 ? 0 : totalBytes - prevTotalBytes),
      serverTokens: obs(index === 0 ? 0 : tokens - prevTokens),
    },
  };
}

/** Builds canonical 8-step calibrated `Resource[]` matching `pins.manifest`. */
export function makeResources(pins: Readonly<RepoPins>): Resource[] {
  const baseEnv = _buildBaseEnv();
  return pins.manifest.steps.map((stepSpec, index) => {
    return _buildResourceStep(stepSpec, index, pins, baseEnv);
  });
}

/** Builds a valid `Campaign` fixture with configurable gates. */
export function makeCampaign(
  pins: Readonly<RepoPins>,
  gates: Campaign["gates"],
): Campaign {
  return {
    schemaVersion: 1,
    runId: "run-cli2026a",
    revision: "1".repeat(40),
    cleanInputHashes: pins.cleanInputHashes,
    sourceHashes: pins.sourceHashes,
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
    activeContext:
      gates.L2 === "passed"
        ? 131072
        : { status: "unknown", reason: "unobserved" },
    outputLimit: 32768,
    contractId: pins.commonId,
    scheduleId: pins.scheduleId,
    calibrationId:
      gates.L2 === "passed"
        ? getCalibrationIdFromResources(makeResources(pins))
        : { status: "pending" },
    gates,
    logicalRoots: {
      inputs: "$INPUTS",
      scratch: "$SCRATCH",
      campaign: "$CAMPAIGN",
    },
  };
}

/** Builds a valid zero-win (measured loss) `Attempt` for one scheduled slot. */
export function makeZeroWinAttempt(options: {
  runId: string;
  slot: Slot;
  pins: Readonly<RepoPins>;
}): Attempt {
  const { slot, pins } = options;
  return {
    schemaVersion: 1,
    campaignId: options.runId,
    slot,
    attemptGroup: 1,
    valid: true,
    invalidationReasons: [],
    fixtureOrInstructionHash: DIG_A,
    verifierHash: DIG_B,
    configId: slot.arm === "bare-pi" ? pins.bareId : pins.legacyId,
    actualOrder: slot.order,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T07:00:00.000Z",
    elapsedMs: 250,
    terminationLatencyMs: obs(5),
    taskBytes: 240,
    firstRequestFingerprints: {
      systemPromptSha256: pins.commonId,
      systemPromptBytes: 2148,
      toolsSha256: HEX_C,
      toolsBytes: 2836,
    },
    pairedOverheadInputs: {
      calibrationStepBytes: obs(4984),
      firstPromptTokens: obs(940),
      taskBytes: 240,
    },
    execution: {
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      terminalReason: "normal_stop",
      turns: obs(2),
      requestedCalls: obs(2),
      callStarts: obs(2),
      callFailures: obs(0),
      errors: obs(0),
      guardEvents: obs(0),
      editEvents: obs(1),
      compactionEvents: obs(0),
      requests: obs(2),
      firstPromptTokens: obs(940),
      inputTokens: obs(1880),
      cacheReadTokens: obs(400),
      cacheWriteTokens: obs(0),
      outputTokens: obs(160),
      interruptedRequests: obs(0),
      drainedRequests: obs(0),
      deliveredBytes: obs(400),
      counterSource: "relay_and_pi",
      coverage: "complete",
    },
    grade: {
      nativeRunId:
        slot.tier === "inner" ? "smevals-run-0001" : "harbor-job-0001",
      nativeGradeOrTrialId:
        slot.tier === "inner" ? "grade-def-0001" : "trial-out-0001",
      collected: obs(4),
      passed: obs(0),
      failed: obs(4),
      verifierStatus: "failed",
      outcome: "fail",
      reward: 0,
      timedPass: false,
      successAfterTimeout: false,
      complete: true,
      reasonCodes: ["task_failed"],
    },
  };
}
