import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVAL_HOME_DIR, EVAL_PATH } from "../barePi/barePi.ts";
import { saveEvidence } from "../evidence/evidence.ts";
import {
  ATTEMPT_SCHEMA,
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  getExpectedOrderedResources,
} from "../evidence/schemas.ts";
import type {
  ArgvToken,
  Attempt,
  Campaign,
  ObservedCount,
  Resource,
} from "../evidence/schemas.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  BOOTSTRAP_DRAWS,
  BOOTSTRAP_SEED,
  bootstrap,
  isCompleteMeasuredRow,
  normalizePairRows,
  xorshift32Step,
} from "./bootstrap.ts";
import { buildReport } from "./report.ts";

const CONTRACT_ID = "a".repeat(64);
const BARE_CONFIG_ID = "1".repeat(64);
const LEGACY_CONFIG_ID = "2".repeat(64);
const HEX_C = "c".repeat(64);
const DIG_A = `sha256:${"a".repeat(64)}`;
const DIG_B = `sha256:${"b".repeat(64)}`;
const SCHEDULE_MANIFEST = loadScheduleManifest();
const ALL_SLOTS = buildSchedule(CONTRACT_ID);

/** Builds an observed non-negative integer diagnostic count. */
function _obs(value: number): ObservedCount {
  return { status: "observed", value };
}

/** Builds a valid sanitized `Campaign` fixture aligned with canonical schedule. */
function _makeCampaign(overrides: Partial<Campaign> = {}): Campaign {
  return {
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
    ...overrides,
  };
}

/** Builds minimal valid `Resource[]` binding arm A and arm B config IDs. */
function _makeResources(): Resource[] {
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  const buildOne = (arm: "bare-pi" | "magpie-legacy"): Resource => {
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
      controlledEnv: {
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
      },
      orderedResources,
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
      toolFingerprints: [{ name: "read", sha256: CONTRACT_ID, bytes: 684 }],
      sectionFingerprints: [{ name: "preamble", sha256: HEX_C, bytes: 126 }],
      resourceByteCounts: {
        systemPromptBytes: 2148,
        toolsTotalBytes: 2836,
        addendumBytes: arm === "bare-pi" ? 0 : 400,
        totalBytes: arm === "bare-pi" ? 4984 : 5384,
      },
      initialServerTokens: _obs(arm === "bare-pi" ? 900 : 1020),
      calibrationStep: arm === "bare-pi" ? 0 : 7,
      calibrationLabel: label,
      signedCalibrationDeltas: {
        bytes: _obs(arm === "bare-pi" ? 0 : 400),
        serverTokens: _obs(arm === "bare-pi" ? 0 : 120),
      },
    };
  };
  return [buildOne("bare-pi"), buildOne("magpie-legacy")];
}

type AttemptSpec = {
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

/** Builds one validated `Attempt` fixture row for report and bootstrap tests. */
function _makeAttempt(spec: Readonly<AttemptSpec>): Attempt {
  const { slot, outcome } = spec;
  const isPass = outcome === "pass";
  const isTimeout = outcome === "timeout_reward_1";
  const isGuard = outcome === "guard_abort";
  const isIncomplete = outcome === "interrupted_incomplete";
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  const elapsedMs =
    spec.elapsedMs ?? (isTimeout ? slot.agentSeconds * 1000 : 500);
  const requestedCalls = spec.requestedCalls ?? 3;
  const outputTokens = spec.outputTokens ?? 200;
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
    terminationLatencyMs: isIncomplete ? unk : _obs(12),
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
      calibrationStepBytes: _obs(slot.arm === "bare-pi" ? 4984 : 5384),
      firstPromptTokens: isIncomplete ? unk : _obs(950),
      taskBytes: spec.taskBytes ?? 320,
    },
    execution: {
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
      turns: _obs(2),
      requestedCalls: isIncomplete ? unk : _obs(requestedCalls),
      callStarts: isIncomplete ? unk : _obs(requestedCalls),
      callFailures: _obs(0),
      errors: _obs(isGuard ? 1 : 0),
      guardEvents: _obs(isGuard ? 1 : 0),
      editEvents: _obs(1),
      compactionEvents: _obs(0),
      requests: _obs(2),
      firstPromptTokens: isIncomplete ? unk : _obs(950),
      inputTokens: isIncomplete ? unk : _obs(1900),
      cacheReadTokens: isIncomplete ? unk : _obs(500),
      cacheWriteTokens: isIncomplete ? unk : _obs(0),
      outputTokens: isIncomplete ? unk : _obs(outputTokens),
      interruptedRequests: _obs(isTimeout || isIncomplete ? 1 : 0),
      drainedRequests: _obs(isTimeout ? 1 : 0),
      deliveredBytes: _obs(512),
      counterSource: isIncomplete ? "none" : "relay_and_pi",
      coverage: isIncomplete ? "partial" : "complete",
    },
    grade: {
      nativeRunId:
        slot.tier === "inner" ? "smevals-run-0001" : "harbor-job-0001",
      nativeGradeOrTrialId: isIncomplete
        ? null
        : slot.tier === "inner"
          ? "grade-def-0001"
          : "trial-out-0001",
      collected: isIncomplete ? unk : _obs(5),
      passed: isIncomplete ? unk : _obs(isPass || isTimeout ? 5 : 2),
      failed: isIncomplete ? unk : _obs(isPass || isTimeout ? 0 : 3),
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
    },
  };
}

/** Finds both scheduled slots for `pairId`. */
function _slotsForPair(pairId: string): [Slot, Slot] {
  const matched = ALL_SLOTS.filter((slot) => {
    return slot.pairId === pairId;
  });
  if (matched.length !== 2) {
    throw new Error(`Expected 2 slots for ${pairId}`);
  }
  return [matched[0]!, matched[1]!];
}

/** Builds the four-pair inner round-1 unit fixture (both, B only, neither, neither) plus required outer smoke pair. */
function _buildFourPairUnitFixture(): Attempt[] {
  const pair1 = _slotsForPair("inner-r1-01-inclusive-date-filter");
  const outerSmoke = _slotsForPair("outer-r1-01-constraints-scheduling");
  const pair2 = _slotsForPair("inner-r1-02-stable-dedupe");
  const pair3 = _slotsForPair("inner-r1-03-csv-quoted-fields");
  const pair4 = _slotsForPair("inner-r1-04-cli-exit-status");
  return [
    // Pair 1 (AB): both pass; joint wall 100 vs 80, calls 4 vs 2, tokens 500 vs 400
    _makeAttempt({
      slot: pair1[0],
      outcome: "pass",
      elapsedMs: 100,
      requestedCalls: 4,
      outputTokens: 500,
    }),
    _makeAttempt({
      slot: pair1[1],
      outcome: "pass",
      elapsedMs: 80,
      requestedCalls: 2,
      outputTokens: 400,
    }),
    // Outer smoke (AB): required before remaining inner pairs in canonical schedule
    _makeAttempt({ slot: outerSmoke[0], outcome: "fail", elapsedMs: 110 }),
    _makeAttempt({ slot: outerSmoke[1], outcome: "fail", elapsedMs: 115 }),
    // Pair 2 (BA): B passes, A times out with reward 1 (diagnostic only!)
    _makeAttempt({ slot: pair2[0], outcome: "pass", elapsedMs: 120 }),
    _makeAttempt({ slot: pair2[1], outcome: "timeout_reward_1" }),
    // Pair 3 (AB): A guard abort, B measured failure
    _makeAttempt({ slot: pair3[0], outcome: "guard_abort", elapsedMs: 140 }),
    _makeAttempt({ slot: pair3[1], outcome: "fail", elapsedMs: 160 }),
    // Pair 4 (BA): neither passes
    _makeAttempt({ slot: pair4[0], outcome: "fail", elapsedMs: 200 }),
    _makeAttempt({ slot: pair4[1], outcome: "fail", elapsedMs: 210 }),
  ];
}

/** Builds a full 11-pair (22-slot) attempt set with per-slot outcome overrides. */
function _buildFullCampaignAttempts(
  choose: (slot: Slot) => Omit<AttemptSpec, "slot">,
): Attempt[] {
  return ALL_SLOTS.map((slot) => {
    return _makeAttempt({ slot, ...choose(slot) });
  });
}

describe("paired report reducer and clustered bootstrap", () => {
  it("keeps losses and compares only joint successes", () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();
    const attempts = _buildFourPairUnitFixture();
    const summary = buildReport({ campaign, resources, attempts });
    const inner = summary.tiers.inner;

    const aPass = inner.armA.timedPasses;
    const bPass = inner.armB.timedPasses;
    const deltaPp = inner.paired.deltaPp;
    const joint = inner.efficiency.jointCount;
    expect([aPass, bPass, deltaPp, joint]).toEqual([1, 2, 25, 1]);

    expect(inner.armA.attempts).toBe(4);
    expect(inner.armB.attempts).toBe(4);
    expect(inner.armA.timeouts).toBe(1);
    expect(inner.armA.successAfterTimeout).toBe(1);
    expect(inner.armA.guardAborts).toBe(1);
    expect(inner.paired).toEqual({
      wins: 1,
      losses: 0,
      both: 1,
      neither: 2,
      deltaPp: 25,
    });

    expect(inner.efficiency.available).toBe(true);
    expect(inner.efficiency.wallMs).toEqual({
      available: true,
      unit: "ms",
      meanA: 100,
      meanB: 80,
      meanDeltaBMinusA: -20,
      magnitude: 20,
      relativeChangePct: -20,
      pairs: [
        {
          pairId: "inner-r1-01-inclusive-date-filter",
          task: "inclusive-date-filter",
          round: 1,
          a: 100,
          b: 80,
          deltaBMinusA: -20,
          magnitude: 20,
        },
      ],
    });
    expect(inner.efficiency.requestedCalls.meanDeltaBMinusA).toBe(-2);
    expect(inner.efficiency.requestedCalls.relativeChangePct).toBe(-50);
    expect(inner.efficiency.outputTokens.meanDeltaBMinusA).toBe(-100);
    expect(inner.efficiency.outputTokens.relativeChangePct).toBe(-20);

    // 4 source tasks contribute to passRateDeltaPp, but only 1 to joint efficiency.
    const passInterval = inner.intervals.find((item) => {
      return item.metric === "passRateDeltaPp";
    });
    expect(passInterval).toBeDefined();
    expect(passInterval?.contributingTasks).toBe(4);
    expect(passInterval?.usableDraws).toBe(BOOTSTRAP_DRAWS);
    expect(
      inner.intervals.filter((item) => {
        return item.metric !== "passRateDeltaPp";
      }),
    ).toEqual([]);

    // Partial fixture (5 of 11 pairs: 4 inner + outer smoke) reports missing slots and nonzero status.
    expect(summary.complete).toBe(false);
    expect(summary.exitCode).toBe(1);
    expect(summary.completedPairs).toBe(5);
    expect(summary.missingSlots.length).toBe(12);
  });

  it("handles all losses, zero common solves, and zero A mean cleanly", () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();

    // Complete 11-pair campaign where every attempt loses is still complete (exit 0).
    const allLosses = _buildFullCampaignAttempts(() => {
      return { outcome: "fail", elapsedMs: 300 };
    });
    const lossSummary = buildReport({
      campaign,
      resources,
      attempts: allLosses,
    });
    expect(lossSummary.complete).toBe(true);
    expect(lossSummary.exitCode).toBe(0);
    expect(lossSummary.completedPairs).toBe(11);
    expect(lossSummary.missingSlots).toEqual([]);
    expect(lossSummary.tiers.inner.armA.attempts).toBe(8);
    expect(lossSummary.tiers.inner.armB.attempts).toBe(8);
    expect(lossSummary.tiers.outer.armA.attempts).toBe(3);
    expect(lossSummary.tiers.outer.armB.attempts).toBe(3);
    expect(lossSummary.tiers.inner.efficiency.available).toBe(false);
    expect(lossSummary.tiers.inner.efficiency.jointCount).toBe(0);
    expect(lossSummary.tiers.inner.efficiency.wallMs.meanA).toBeNull();
    expect(lossSummary.tiers.outer.efficiency.available).toBe(false);

    // Disjoint wins (no common solves): A solves pair 1, B solves pair 2.
    const disjointAttempts = _buildFullCampaignAttempts((slot) => {
      if (
        slot.pairId === "inner-r1-01-inclusive-date-filter" &&
        slot.arm === "bare-pi"
      ) {
        return { outcome: "pass" };
      }
      if (
        slot.pairId === "inner-r1-02-stable-dedupe" &&
        slot.arm === "magpie-legacy"
      ) {
        return { outcome: "pass" };
      }
      return { outcome: "fail" };
    });
    const disjointSummary = buildReport({
      campaign,
      resources,
      attempts: disjointAttempts,
    });
    expect(disjointSummary.tiers.inner.paired.wins).toBe(1);
    expect(disjointSummary.tiers.inner.paired.losses).toBe(1);
    expect(disjointSummary.tiers.inner.efficiency.available).toBe(false);
    expect(disjointSummary.tiers.inner.efficiency.jointCount).toBe(0);

    // Zero A mean on requestedCalls gives finite signed diff and null relative %.
    const zeroAMeanAttempts = _buildFullCampaignAttempts((slot) => {
      if (
        slot.pairId === "inner-r1-01-inclusive-date-filter" ||
        slot.pairId === "inner-r1-02-stable-dedupe"
      ) {
        return {
          outcome: "pass",
          elapsedMs: slot.arm === "bare-pi" ? 100 : 90,
          requestedCalls: slot.arm === "bare-pi" ? 0 : 2,
          outputTokens: slot.arm === "bare-pi" ? 100 : 120,
        };
      }
      return { outcome: "fail" };
    });
    const zeroSummary = buildReport({
      campaign,
      resources,
      attempts: zeroAMeanAttempts,
    });
    const calls = zeroSummary.tiers.inner.efficiency.requestedCalls;
    expect(calls.available).toBe(true);
    expect(calls.meanA).toBe(0);
    expect(calls.meanB).toBe(2);
    expect(calls.meanDeltaBMinusA).toBe(2);
    expect(calls.magnitude).toBe(2);
    expect(calls.relativeChangePct).toBeNull();
    expect(
      zeroSummary.tiers.inner.intervals.find((item) => {
        return item.metric === "requestedCallsRelativePct";
      }),
    ).toBeUndefined();
    expect(
      zeroSummary.tiers.inner.intervals.find((item) => {
        return item.metric === "requestedCallsDelta";
      }),
    ).toBeDefined();
  });

  it("pins xorshift32 seed 20261218 per tier, preserves draw multiplicity, and omits intervals with under two source tasks", () => {
    // Verify exact unsigned xorshift32 bit shifts (13 left, 17 right, 5 left).
    let expected = BOOTSTRAP_SEED >>> 0;
    expected = (expected ^ (expected << 13)) >>> 0;
    expected = (expected ^ (expected >>> 17)) >>> 0;
    expected = (expected ^ (expected << 5)) >>> 0;
    expect(xorshift32Step(BOOTSTRAP_SEED)).toBe(expected);

    // Two distinct inner tasks across both rounds -> 4 valid pairs (task0: +50pp, task1: -50pp).
    // Draws that repeat task0 twice yield +50pp; task1 twice yield -50pp; one of each yields 0pp.
    // Because multiplicity is preserved across 2 pairs per task, all 3 values appear.
    const t1r1 = _slotsForPair("inner-r1-01-inclusive-date-filter");
    const t1r2 = _slotsForPair("inner-r2-01-inclusive-date-filter");
    const t2r1 = _slotsForPair("inner-r1-02-stable-dedupe");
    const t2r2 = _slotsForPair("inner-r2-02-stable-dedupe");
    const rows: Attempt[] = [
      // task 1 round 1: B wins (both rounds -> B=2, A=1 => +50pp)
      _makeAttempt({ slot: t1r1[0], outcome: "fail" }),
      _makeAttempt({ slot: t1r1[1], outcome: "pass" }),
      // task 1 round 2: both pass
      _makeAttempt({ slot: t1r2[0], outcome: "pass", elapsedMs: 80 }),
      _makeAttempt({ slot: t1r2[1], outcome: "pass", elapsedMs: 100 }),
      // task 2 round 1: A wins (both rounds -> B=1, A=2 => -50pp)
      _makeAttempt({ slot: t2r1[0], outcome: "fail" }),
      _makeAttempt({ slot: t2r1[1], outcome: "pass" }),
      // task 2 round 2: both pass
      _makeAttempt({ slot: t2r2[0], outcome: "pass", elapsedMs: 100 }),
      _makeAttempt({ slot: t2r2[1], outcome: "pass", elapsedMs: 60 }),
    ];

    const intervals = bootstrap(rows);
    const passCi = intervals.find((item) => {
      return item.tier === "inner" && item.metric === "passRateDeltaPp";
    });
    expect(passCi).toBeDefined();
    expect(passCi?.seed).toBe(20261218);
    expect(passCi?.draws).toBe(10000);
    expect(passCi?.usableDraws).toBe(10000);
    expect(passCi?.contributingTasks).toBe(2);
    expect(passCi?.lower).toBe(-50);
    expect(passCi?.upper).toBe(50);

    // One task with 2 rounds jointly solved has jointCount=2 but only 1 source task -> omit efficiency CIs!
    const singleTaskJoint: Attempt[] = [
      _makeAttempt({ slot: t1r1[0], outcome: "pass", elapsedMs: 100 }),
      _makeAttempt({ slot: t1r1[1], outcome: "pass", elapsedMs: 80 }),
      _makeAttempt({ slot: t1r2[0], outcome: "pass", elapsedMs: 120 }),
      _makeAttempt({ slot: t1r2[1], outcome: "pass", elapsedMs: 90 }),
      _makeAttempt({ slot: t2r1[0], outcome: "fail" }),
      _makeAttempt({ slot: t2r1[1], outcome: "fail" }),
      _makeAttempt({ slot: t2r2[0], outcome: "fail" }),
      _makeAttempt({ slot: t2r2[1], outcome: "fail" }),
    ];
    const singleTaskIntervals = bootstrap(singleTaskJoint);
    expect(
      singleTaskIntervals.filter((item) => {
        return item.metric !== "passRateDeltaPp";
      }),
    ).toEqual([]);
  });

  it("flags mismatched pins, duplicates, wrong order, missing slots, and interrupted evidence", () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();
    const pair1 = _slotsForPair("inner-r1-01-inclusive-date-filter");
    const outerSmoke = _slotsForPair("outer-r1-01-constraints-scheduling");

    // 1. Mismatched paired input hash between A and B.
    const mismatchHashSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          fixtureOrInstructionHash: DIG_A,
        }),
        _makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          fixtureOrInstructionHash: DIG_B,
        }),
      ],
    });
    expect(mismatchHashSummary.complete).toBe(false);
    expect(mismatchHashSummary.exitCode).toBe(1);
    expect(mismatchHashSummary.completedPairs).toBe(0);
    expect(mismatchHashSummary.reasonCodes).toContain("pin_mismatch");

    // 2. Duplicate valid groups for the same pair (no best-of selection).
    const dupGroupSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({
          slot: pair1[0],
          outcome: "fail",
          attemptGroup: 1,
          actualOrder: 1,
        }),
        _makeAttempt({
          slot: pair1[1],
          outcome: "fail",
          attemptGroup: 1,
          actualOrder: 2,
        }),
        _makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 3,
        }),
        _makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 4,
        }),
      ],
    });
    expect(dupGroupSummary.completedPairs).toBe(0);
    expect(dupGroupSummary.reasonCodes).toContain("pin_mismatch");

    // 3. Reversed arm actualOrder on an AB pair.
    const wrongOrderSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 2 }),
        _makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 1 }),
      ],
    });
    expect(wrongOrderSummary.completedPairs).toBe(0);
    expect(wrongOrderSummary.reasonCodes).toContain("pin_mismatch");

    // 4. Interrupted incomplete evidence in group 1 excluded; valid group 2 counts once.
    const repairedSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({
          slot: pair1[0],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 1,
        }),
        _makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 2,
        }),
        _makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 3,
        }),
        _makeAttempt({
          slot: outerSmoke[0],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 4,
        }),
      ],
    });
    expect(repairedSummary.completedPairs).toBe(1);
    expect(repairedSummary.invalidGroups.length).toBe(2);
    expect(repairedSummary.complete).toBe(false);
    expect(repairedSummary.exitCode).toBe(1);
    expect(repairedSummary.reasonCodes).toContain("drain_failed");

    // 5. Mismatched campaign scheduleId pin.
    const badScheduleSummary = buildReport({
      campaign: _makeCampaign({ scheduleId: "f".repeat(64) }),
      resources,
      attempts: _buildFullCampaignAttempts(() => {
        return { outcome: "pass" };
      }),
    });
    expect(badScheduleSummary.complete).toBe(false);
    expect(badScheduleSummary.exitCode).toBe(1);
    expect(badScheduleSummary.reasonCodes).toContain("pin_mismatch");

    // 6. Duplicate arm rows in same group, mismatched configId, mismatched campaignId.
    const dupArmSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({ slot: pair1[0], outcome: "pass" }),
        _makeAttempt({ slot: pair1[0], outcome: "pass" }),
        _makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
    });
    expect(dupArmSummary.completedPairs).toBe(0);
    expect(dupArmSummary.reasonCodes).toContain("pin_mismatch");

    const badConfigSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          configId: "9".repeat(64),
        }),
        _makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
    });
    expect(badConfigSummary.completedPairs).toBe(0);
    expect(badConfigSummary.reasonCodes).toContain("pin_mismatch");

    const badCampaignSummary = buildReport({
      campaign,
      resources,
      attempts: [
        _makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          campaignId: "run-other99",
        }),
        _makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
    });
    expect(badCampaignSummary.completedPairs).toBe(0);
    expect(badCampaignSummary.reasonCodes).toContain("pin_mismatch");

    // 7. Over-budget elapsedMs cannot pass even if grade.timedPass was tampered true.
    const overBudgetRow = _makeAttempt({
      slot: pair1[0],
      outcome: "pass",
      elapsedMs: pair1[0].agentSeconds * 1000 + 1,
    });
    const overBudgetSummary = buildReport({
      campaign,
      resources,
      attempts: [
        overBudgetRow,
        _makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
    });
    expect(overBudgetSummary.tiers.inner.armA.timedPasses).toBe(0);
    expect(overBudgetSummary.tiers.inner.armB.timedPasses).toBe(1);

    // 8. Missing arm pins in resources must fail configId validation (never bypass).
    const fullAttempts = _buildFullCampaignAttempts(() => {
      return { outcome: "pass" };
    });
    const emptyResourcesSummary = buildReport({
      campaign,
      resources: [],
      attempts: fullAttempts,
    });
    expect(emptyResourcesSummary.complete).toBe(false);
    expect(emptyResourcesSummary.exitCode).toBe(1);
    expect(emptyResourcesSummary.completedPairs).toBe(0);
    expect(emptyResourcesSummary.reasonCodes).toContain("pin_mismatch");

    const oneArmResourcesSummary = buildReport({
      campaign,
      resources: resources.filter((item) => {
        return item.arm === "bare-pi";
      }),
      attempts: fullAttempts,
    });
    expect(oneArmResourcesSummary.complete).toBe(false);
    expect(oneArmResourcesSummary.exitCode).toBe(1);
    expect(oneArmResourcesSummary.completedPairs).toBe(0);
    expect(oneArmResourcesSummary.reasonCodes).toContain("pin_mismatch");

    // 9. Foreign campaignId or unscheduled pairId rows alongside 11 valid pairs must fail completion.
    const foreignRow = _makeAttempt({
      slot: pair1[0],
      outcome: "pass",
      campaignId: "run-foreign99",
      attemptGroup: 9,
      actualOrder: 99,
    });
    const withForeignRow = buildReport({
      campaign,
      resources,
      attempts: [...fullAttempts, foreignRow],
    });
    expect(withForeignRow.complete).toBe(false);
    expect(withForeignRow.exitCode).toBe(1);
    expect(withForeignRow.status).toBe("fault");
    expect(withForeignRow.reasonCodes).toContain("pin_mismatch");

    const unscheduledOuterRow = _makeAttempt({
      slot: {
        ...ALL_SLOTS[2]!,
        pairId: "outer-r2-01-constraints-scheduling",
        round: 2,
      },
      outcome: "pass",
      attemptGroup: 1,
      actualOrder: 100,
    });
    const withUnscheduledRow = buildReport({
      campaign,
      resources,
      attempts: [...fullAttempts, unscheduledOuterRow],
    });
    expect(withUnscheduledRow.complete).toBe(false);
    expect(withUnscheduledRow.exitCode).toBe(1);
    expect(withUnscheduledRow.status).toBe("fault");
    expect(withUnscheduledRow.reasonCodes).toContain("pin_mismatch");
  });

  it("produces stable deterministic output bytes and persists cleanly via saveEvidence", async () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();
    const ordered = _buildFullCampaignAttempts((slot) => {
      return {
        outcome: slot.order % 3 === 0 ? "fail" : "pass",
        elapsedMs: 100 + slot.order * 10,
        requestedCalls: 2 + (slot.order % 3),
        outputTokens: 200 + slot.order * 5,
      };
    });
    const reversed = [...ordered].reverse();

    const first = buildReport({ campaign, resources, attempts: ordered });
    const second = buildReport({ campaign, resources, attempts: reversed });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(second.summarySha256).toBe(first.summarySha256);

    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-rep-save-")),
    );
    const out = join(sandbox, "campaign");
    try {
      await saveEvidence({ out, kind: "summary", value: first });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects duplicate ordinals (all 1 or 2), interleaved pairs, out-of-order retries, and out-of-sequence smoke before reduction (I16)", () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();
    const pair1 = _slotsForPair("inner-r1-01-inclusive-date-filter");
    const pair2 = _slotsForPair("outer-r1-01-constraints-scheduling");
    const pair3 = _slotsForPair("inner-r1-02-stable-dedupe");

    // 1. Codex exploit: replace every actualOrder with 1 or 2 keeping within-pair AB/BA order.
    const dupOrdinalFull = _buildFullCampaignAttempts((slot) => {
      const firstArm = slot.pairOrder === "AB" ? "bare-pi" : "magpie-legacy";
      return {
        outcome: "pass",
        actualOrder: slot.arm === firstArm ? 1 : 2,
      };
    });
    const dupOrdinalSummary = buildReport({
      campaign,
      resources,
      attempts: dupOrdinalFull,
    });
    expect(dupOrdinalSummary.complete).toBe(false);
    expect(dupOrdinalSummary.exitCode).toBe(1);
    expect(dupOrdinalSummary.status).toBe("fault");
    expect(dupOrdinalSummary.completedPairs).toBe(0);
    expect(dupOrdinalSummary.reasonCodes).toContain("pin_mismatch");
    expect(bootstrap(dupOrdinalFull)).toEqual([]);

    // 2. Interleaved pairs (pair1 arm 1, pair2 arm 1, pair1 arm 2, pair2 arm 2).
    const interleaved = [
      _makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 1 }),
      _makeAttempt({ slot: pair2[0], outcome: "pass", actualOrder: 2 }),
      _makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 3 }),
      _makeAttempt({ slot: pair2[1], outcome: "pass", actualOrder: 4 }),
    ];
    const interleavedSummary = buildReport({
      campaign,
      resources,
      attempts: interleaved,
    });
    expect(interleavedSummary.complete).toBe(false);
    expect(interleavedSummary.exitCode).toBe(1);
    expect(interleavedSummary.status).toBe("fault");
    expect(interleavedSummary.completedPairs).toBe(0);
    expect(interleavedSummary.reasonCodes).toContain("pin_mismatch");

    // 3. Out-of-order retry: group 2 precedes group 1.
    const reversedRetry = [
      _makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 1,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 2,
      }),
      _makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        attemptGroup: 1,
        actualOrder: 3,
      }),
    ];
    const reversedRetrySummary = buildReport({
      campaign,
      resources,
      attempts: reversedRetry,
    });
    expect(reversedRetrySummary.complete).toBe(false);
    expect(reversedRetrySummary.exitCode).toBe(1);
    expect(reversedRetrySummary.completedPairs).toBe(0);
    expect(reversedRetrySummary.reasonCodes).toContain("pin_mismatch");

    // 4. Out-of-order retry across pairs: pair1 torn -> pair2 runs -> pair1 retried later.
    const lateRetry = [
      _makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        attemptGroup: 1,
        actualOrder: 1,
      }),
      _makeAttempt({ slot: pair2[0], outcome: "pass", actualOrder: 2 }),
      _makeAttempt({ slot: pair2[1], outcome: "pass", actualOrder: 3 }),
      _makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 4,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 5,
      }),
    ];
    const lateRetrySummary = buildReport({
      campaign,
      resources,
      attempts: lateRetry,
    });
    expect(lateRetrySummary.complete).toBe(false);
    expect(lateRetrySummary.exitCode).toBe(1);
    expect(lateRetrySummary.completedPairs).toBe(0);
    expect(lateRetrySummary.reasonCodes).toContain("pin_mismatch");

    // 5. Outer smoke before inner smoke AND remaining pair before outer smoke.
    const swappedSmoke = [
      _makeAttempt({ slot: pair2[0], outcome: "pass", actualOrder: 1 }),
      _makeAttempt({ slot: pair2[1], outcome: "pass", actualOrder: 2 }),
      _makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 3 }),
      _makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 4 }),
    ];
    const swappedSmokeSummary = buildReport({
      campaign,
      resources,
      attempts: swappedSmoke,
    });
    expect(swappedSmokeSummary.completedPairs).toBe(0);
    expect(swappedSmokeSummary.reasonCodes).toContain("pin_mismatch");

    const skippedOuterSmoke = [
      _makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 1 }),
      _makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 2 }),
      _makeAttempt({ slot: pair3[0], outcome: "pass", actualOrder: 3 }),
      _makeAttempt({ slot: pair3[1], outcome: "pass", actualOrder: 4 }),
    ];
    const skippedOuterSummary = buildReport({
      campaign,
      resources,
      attempts: skippedOuterSmoke,
    });
    expect(skippedOuterSummary.completedPairs).toBe(0);
    expect(skippedOuterSummary.reasonCodes).toContain("pin_mismatch");
  });

  it("R6: rejects a second arm dispatched after an invalid first arm in the same group while preserving immediate group-2 retry", () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();
    const pair1 = _slotsForPair("inner-r1-01-inclusive-date-filter");

    // 1. Legitimate v3-style retry: invalid arm 1 alone in group 1, immediately retried in group 2 -> accepted!
    const validGroupRetry = [
      _makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        attemptGroup: 1,
        actualOrder: 1,
      }),
      _makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 2,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 3,
      }),
    ];
    const validRetrySummary = buildReport({
      campaign,
      resources,
      attempts: validGroupRetry,
    });
    expect(validRetrySummary.completedPairs).toBe(1);
    expect(validRetrySummary.reasonCodes).not.toContain("pin_mismatch");

    // 2. Illegal history: invalid arm 1 followed by arm 2 in group 1 (even if later retried in group 2) -> rejected!
    const illegalSecondArm = [
      _makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        attemptGroup: 1,
        actualOrder: 1,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 1,
        actualOrder: 2,
      }),
      _makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 3,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 4,
      }),
    ];
    const rejectedSummary = buildReport({
      campaign,
      resources,
      attempts: illegalSecondArm,
    });
    expect(rejectedSummary.complete).toBe(false);
    expect(rejectedSummary.exitCode).toBe(1);
    expect(rejectedSummary.status).toBe("fault");
    expect(rejectedSummary.completedPairs).toBe(0);
    expect(rejectedSummary.reasonCodes).toContain("pin_mismatch");
    expect(bootstrap(illegalSecondArm)).toEqual([]);

    // 3. Control: valid measured arm 1 followed by invalid arm 2 in group 1, then retried in group 2 -> legitimate!
    const validFirstInvalidSecond = [
      _makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 1,
        actualOrder: 1,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "interrupted_incomplete",
        attemptGroup: 1,
        actualOrder: 2,
      }),
      _makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 3,
      }),
      _makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 4,
      }),
    ];
    const validSecondFaultSummary = buildReport({
      campaign,
      resources,
      attempts: validFirstInvalidSecond,
    });
    expect(validSecondFaultSummary.completedPairs).toBe(1);
    expect(validSecondFaultSummary.reasonCodes).not.toContain("pin_mismatch");
  });

  it("N7 & N2: rejects valid rows with unknown/mismatched pairedOverheadInputs.taskBytes or unknown timeout/start/reloaded fields while allowing them on fault rows", () => {
    const campaign = _makeCampaign();
    const resources = _makeResources();
    const fullAttempts = _buildFullCampaignAttempts(() => {
      return { outcome: "pass" };
    });
    const pair1 = _slotsForPair("inner-r1-01-inclusive-date-filter");
    const validA = _makeAttempt({
      slot: pair1[0],
      outcome: "pass",
      actualOrder: 1,
    });
    const validB = _makeAttempt({
      slot: pair1[1],
      outcome: "pass",
      actualOrder: 2,
    });

    // 1. Valid row with tagged unknown pairedOverheadInputs.taskBytes MUST fail schema, isCompleteMeasuredRow, normalizePairRows, and buildReport.
    const unknownPairedBytesRow = {
      ...validA,
      pairedOverheadInputs: {
        ...validA.pairedOverheadInputs,
        taskBytes: {
          status: "unknown" as const,
          reason: "unobserved" as const,
        },
      },
    } as Attempt;
    expect(isCompleteMeasuredRow(unknownPairedBytesRow)).toBe(false);
    expect(normalizePairRows([unknownPairedBytesRow, validB]).ok).toBe(false);
    expect(ATTEMPT_SCHEMA.safeParse(unknownPairedBytesRow).success).toBe(false);
    const mutatedFull = fullAttempts.map((row, index) => {
      return index === 0
        ? {
            ...row,
            pairedOverheadInputs: {
              ...row.pairedOverheadInputs,
              taskBytes: {
                status: "unknown" as const,
                reason: "unobserved" as const,
              },
            },
          }
        : row;
    }) as Attempt[];
    expect(() => {
      buildReport({ campaign, resources, attempts: mutatedFull });
    }).toThrow();

    // 2. Valid row with mismatched numeric pairedOverheadInputs.taskBytes !== taskBytes MUST also be rejected.
    const mismatchedPairedBytesRow: Attempt = {
      ...validA,
      pairedOverheadInputs: {
        ...validA.pairedOverheadInputs,
        taskBytes: Number(validA.taskBytes) + 1,
      },
    };
    expect(isCompleteMeasuredRow(mismatchedPairedBytesRow)).toBe(false);
    expect(normalizePairRows([mismatchedPairedBytesRow, validB]).ok).toBe(
      false,
    );
    expect(ATTEMPT_SCHEMA.safeParse(mismatchedPairedBytesRow).success).toBe(
      false,
    );

    // 3. Valid row with unknown timeout flags, startedAtUtc, or reloaded MUST also be rejected.
    const unknownVal = {
      status: "unknown" as const,
      reason: "unobserved" as const,
    };
    const invalidValidRows: unknown[] = [
      {
        ...validA,
        execution: { ...validA.execution, supervisorTimeout: unknownVal },
      },
      {
        ...validA,
        execution: { ...validA.execution, nativeTimeout: unknownVal },
      },
      { ...validA, startedAtUtc: unknownVal },
      { ...validA, reloaded: unknownVal },
    ];
    invalidValidRows.forEach((candidate) => {
      expect(ATTEMPT_SCHEMA.safeParse(candidate).success).toBe(false);
      expect(isCompleteMeasuredRow(candidate as Attempt)).toBe(false);
    });

    // 4. Fault row (valid: false) MAY carry unknown pairedOverheadInputs.taskBytes, timeout flags, startedAtUtc, and reloaded.
    const faultRow = {
      ..._makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        actualOrder: 1,
      }),
      valid: false,
      reloaded: unknownVal,
      startedAtUtc: unknownVal,
      reservedAtUtc: "2026-12-19T05:00:00.000Z",
      taskBytes: unknownVal,
      pairedOverheadInputs: {
        ...validA.pairedOverheadInputs,
        taskBytes: unknownVal,
      },
      execution: {
        ...validA.execution,
        supervisorTimeout: unknownVal,
        nativeTimeout: unknownVal,
        lastObservedPhase: "dispatching" as const,
      },
    };
    expect(ATTEMPT_SCHEMA.safeParse(faultRow).success).toBe(true);
    expect(isCompleteMeasuredRow(faultRow as Attempt)).toBe(false);
  });
});
