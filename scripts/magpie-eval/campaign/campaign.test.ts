import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { EVAL_HOME_DIR, EVAL_PATH } from "../barePi/barePi.ts";
import {
  createOwnedScratch,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import {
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
import { loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { OllamaResidencyClient } from "../supervisor/supervisor.ts";
import { executePairs } from "./campaign.ts";
import {
  computeCampaignCleanInputHashes,
  computeCampaignSourceHashes,
  recoverCampaign,
  resolveSiblingRuntimeDir,
} from "./recovery.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DIG_A = `sha256:${"a".repeat(64)}`;
const DIG_B = `sha256:${"b".repeat(64)}`;
const HEX_C = "c".repeat(64);

/** Builds an observed integer diagnostic count. */
function _obs(value: number): ObservedCount {
  return { status: "observed", value };
}

/** Builds a clean fake local Ollama residency client tracking warm calls. */
function _makeFakeOllama(calls: string[]): OllamaResidencyClient {
  let running = false;
  return {
    listTags: async () => {
      calls.push("tags");
      return ["inkling-2-mini-128k:latest"];
    },
    listRunning: async () => {
      calls.push("ps");
      return running ? ["inkling-2-mini-128k:latest"] : [];
    },
    warmModel: async () => {
      calls.push("warm");
      running = true;
    },
  };
}

type CachedRepoPins = {
  bareId: string;
  legacyId: string;
  commonId: string;
  cleanInputHashes: Campaign["cleanInputHashes"];
  sourceHashes: NonNullable<Campaign["sourceHashes"]>;
};

let cachedRepoPins: CachedRepoPins | undefined;

/** Loads pinned repo IDs and live hashes once per test file without heavy node_modules contention. */
async function _getRepoPins(): Promise<CachedRepoPins> {
  if (cachedRepoPins !== undefined) {
    return cachedRepoPins;
  }
  const [calRaw, cleanInputHashes, sourceHashes] = await Promise.all([
    readFile(join(REPO_ROOT, "evals", "magpie", "calibration.v1.json"), "utf8"),
    computeCampaignCleanInputHashes(REPO_ROOT),
    computeCampaignSourceHashes(REPO_ROOT),
  ]);
  const calibration = JSON.parse(calRaw) as {
    bareId: string;
    legacyId: string;
    commonId: string;
  };
  cachedRepoPins = {
    bareId: calibration.bareId,
    legacyId: calibration.legacyId,
    commonId: calibration.commonId,
    cleanInputHashes,
    sourceHashes,
  };
  return cachedRepoPins;
}

/** Fast verified baseline check callback reusing `beforeAll`'s verified commonId. */
async function _verifyCachedBaseline(): Promise<{ commonId: string }> {
  const pins = await _getRepoPins();
  return { commonId: pins.commonId };
}

/** Seeds a staged and calibrated campaign directory outside Git with real repo pins. */
async function _seedCalibratedCampaign(options: {
  out: string;
  runId?: string;
  gates?: Campaign["gates"];
}): Promise<{
  campaign: Campaign;
  bareId: string;
  legacyId: string;
  commonId: string;
}> {
  const { bareId, legacyId, commonId, cleanInputHashes, sourceHashes } =
    await _getRepoPins();
  const baseline = { bareId, legacyId, commonId };
  const schedule = loadScheduleManifest(REPO_ROOT);
  const campaign: Campaign = {
    schemaVersion: 1,
    runId: options.runId ?? "run-camp2026a",
    revision: "1".repeat(40),
    cleanInputHashes,
    sourceHashes,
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
    contractId: baseline.commonId,
    scheduleId: schedule.scheduleId,
    calibrationId: HEX_C,
    gates: options.gates ?? {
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
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  const buildResource = (
    arm: "bare-pi" | "magpie-legacy",
    configId: string,
  ): Resource => {
    const label = arm === "bare-pi" ? "bare" : "addendum";
    const childArgv = buildCalibrationChildArgv(label);
    const wrapperArgv: ArgvToken[] =
      buildAllowedWrapperArgv({ arm, calibrationLabel: label })[0] ?? [];
    const orderedResources = getExpectedOrderedResources(label).map(
      (entry, index) => {
        return { ...entry, order: index + 1, sha256: baseline.commonId };
      },
    );
    return {
      schemaVersion: 1,
      arm,
      configId,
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
      toolFingerprints: [
        { name: "read", sha256: baseline.commonId, bytes: 684 },
      ],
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
  await saveEvidence({ out: options.out, kind: "campaign", value: campaign });
  await saveEvidence({
    out: options.out,
    kind: "resources",
    value: [
      buildResource("bare-pi", baseline.bareId),
      buildResource("magpie-legacy", baseline.legacyId),
    ],
  });
  return {
    campaign,
    bareId: baseline.bareId,
    legacyId: baseline.legacyId,
    commonId: baseline.commonId,
  };
}

/** Synthesizes a valid or faulted `Attempt` for a slot execution callback. */
function _buildSyntheticAttempt(options: {
  campaignId: string;
  slot: Slot;
  configId: string;
  attemptGroup: number;
  actualOrder: number;
  mode: "pass" | "loss" | "fault" | "no_verifier_tests";
}): Attempt {
  const { slot, mode } = options;
  const isPass = mode === "pass";
  const isFault = mode === "fault";
  const noTests = mode === "no_verifier_tests";
  const unk = { status: "unknown" as const, reason: "stream_dropped" as const };
  return {
    schemaVersion: 1,
    campaignId: options.campaignId,
    slot,
    attemptGroup: options.attemptGroup,
    valid: !isFault && !noTests,
    invalidationReasons: isFault
      ? ["transport_failed"]
      : noTests
        ? ["no_tests_collected"]
        : [],
    fixtureOrInstructionHash: DIG_A,
    verifierHash: DIG_B,
    configId: options.configId,
    actualOrder: options.actualOrder,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T06:00:00.000Z",
    elapsedMs: 120,
    terminationLatencyMs: _obs(5),
    taskBytes: 256,
    firstRequestFingerprints: isFault
      ? unk
      : {
          systemPromptSha256: slot.commonId,
          systemPromptBytes: 2148,
          toolsSha256: HEX_C,
          toolsBytes: 2836,
        },
    pairedOverheadInputs: {
      calibrationStepBytes: _obs(4984),
      firstPromptTokens: isFault ? unk : _obs(950),
      taskBytes: 256,
    },
    execution: {
      exitCode: isFault ? 1 : 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      terminalReason: isFault ? "transport_error" : "normal_stop",
      turns: _obs(2),
      requestedCalls: isFault ? unk : _obs(2),
      callStarts: isFault ? unk : _obs(2),
      callFailures: _obs(0),
      errors: _obs(isFault ? 1 : 0),
      guardEvents: _obs(0),
      editEvents: _obs(1),
      compactionEvents: _obs(0),
      requests: _obs(2),
      firstPromptTokens: isFault ? unk : _obs(950),
      inputTokens: isFault ? unk : _obs(1900),
      cacheReadTokens: isFault ? unk : _obs(400),
      cacheWriteTokens: isFault ? unk : _obs(0),
      outputTokens: isFault ? unk : _obs(180),
      interruptedRequests: _obs(0),
      drainedRequests: _obs(0),
      deliveredBytes: _obs(512),
      counterSource: isFault ? "none" : "relay_and_pi",
      coverage: isFault ? "partial" : "complete",
    },
    grade: {
      nativeRunId:
        slot.tier === "inner" ? "smevals-run-0001" : "harbor-job-0001",
      nativeGradeOrTrialId:
        isFault || noTests
          ? null
          : slot.tier === "inner"
            ? "grade-def-0001"
            : "trial-out-0001",
      collected: isFault ? unk : _obs(noTests ? 0 : 4),
      passed: isFault ? unk : _obs(isPass ? 4 : 0),
      failed: isFault ? unk : _obs(isPass ? 0 : noTests ? 0 : 4),
      verifierStatus: isFault
        ? "missing"
        : noTests
          ? "error"
          : isPass
            ? "passed"
            : "failed",
      outcome: isFault || noTests ? "incomplete" : isPass ? "pass" : "fail",
      reward: isFault || noTests ? null : isPass ? 1 : 0,
      timedPass: isPass,
      successAfterTimeout: false,
      complete: !isFault && !noTests,
      reasonCodes: isFault
        ? ["transport_failed"]
        : noTests
          ? ["no_tests_collected"]
          : isPass
            ? ["ok"]
            : ["task_failed"],
    },
  };
}

describe("campaign recovery and pair execution orchestration", () => {
  beforeAll(async () => {
    await _getRepoPins();
  }, 30_000);

  it("keeps a valid smoke loss and invalidates a torn pair", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-torn-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign } = await _seedCalibratedCampaign({ out });
      const runtimeDir = resolveSiblingRuntimeDir(out);
      const leftoverScratch = await createOwnedScratch({
        parentDir: join(runtimeDir, "scratch"),
        runId: campaign.runId,
        out,
      });

      const ollamaCalls: string[] = [];
      const ollama = _makeFakeOllama(ollamaCalls);

      // Interrupt right after arm 1 of first inner AB pair (torn pair).
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: ollama,
          runInnerSlot: async (ctx) => {
            return _buildSyntheticAttempt({
              campaignId: ctx.campaignId,
              slot: ctx.slot,
              configId: ctx.configId,
              attemptGroup: ctx.attemptGroup,
              actualOrder: ctx.actualOrder,
              mode: "loss",
            });
          },
          runInnerReport: async () => {
            return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
          },
          afterSlotPersisted: (attempt) => {
            if (attempt.slot.order === 1 && attempt.attemptGroup === 1) {
              throw new Error("simulated crash before arm 2");
            }
          },
        }),
      ).rejects.toThrow("simulated crash before arm 2");

      // Leftover owned scratch was cleaned up, retained evidence intact.
      await expect(lstat(leftoverScratch)).rejects.toThrow();
      const afterCrash = await readEvidence(out);
      expect(afterCrash.attempts.length).toBe(1);

      // Resume smoke: invalid first AB reruns as group 2 in exact AB order with
      // valid smoke losses; interrupt outer smoke AFTER both rows persist but
      // BEFORE pair marker is written.
      const repairOrder: string[] = [];
      let outerRowsPersisted = 0;
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: ollama,
          runInnerSlot: async (ctx) => {
            if (ctx.slot.pairId === "inner-r1-01-inclusive-date-filter") {
              repairOrder.push(ctx.slot.arm);
            }
            return _buildSyntheticAttempt({
              campaignId: ctx.campaignId,
              slot: ctx.slot,
              configId: ctx.configId,
              attemptGroup: ctx.attemptGroup,
              actualOrder: ctx.actualOrder,
              mode: "loss",
            });
          },
          runInnerReport: async () => {
            return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
          },
          runOuterSlot: async (ctx) => {
            return _buildSyntheticAttempt({
              campaignId: ctx.campaignId,
              slot: ctx.slot,
              configId: ctx.configId,
              attemptGroup: ctx.attemptGroup,
              actualOrder: ctx.actualOrder,
              mode: "loss",
            });
          },
          afterSlotPersisted: (attempt) => {
            if (attempt.slot.tier === "outer") {
              outerRowsPersisted += 1;
              if (outerRowsPersisted === 2) {
                throw new Error("simulated crash before outer pair marker");
              }
            }
          },
        }),
      ).rejects.toThrow("simulated crash before outer pair marker");

      expect(repairOrder).toEqual(["bare-pi", "magpie-legacy"]);

      // Recover atomically promotes the 2 valid outer rows into a completed pair.
      const recovered = await recoverCampaign(out, {
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
      });
      expect(recovered.gates.L3).toBe("passed");

      // Re-running smoke replays ZERO valid slots (valid smoke losses kept!).
      const replayedValidSlots: string[] = [];
      const smokeSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: ollama,
        runInnerSlot: async (ctx) => {
          replayedValidSlots.push(`${ctx.slot.pairId}:${ctx.slot.arm}`);
          throw new Error("should not replay valid inner smoke loss");
        },
        runOuterSlot: async (ctx) => {
          replayedValidSlots.push(`${ctx.slot.pairId}:${ctx.slot.arm}`);
          throw new Error("should not replay valid outer smoke loss");
        },
      });
      expect(replayedValidSlots).toEqual([]);
      expect(smokeSummary.completedPairs).toBe(2);
      expect(smokeSummary.tiers.inner.armA.timedPasses).toBe(0);
      expect(smokeSummary.tiers.inner.armB.timedPasses).toBe(0);
      expect(smokeSummary.tiers.outer.validPairs).toBe(1);

      // Verify zero mixed-group pairs across persisted evidence (prior torn row retained).
      const evidence = await readEvidence(out);
      expect(evidence.attempts.length).toBe(5);
      const validByPair = new Map<string, Set<number>>();
      smokeSummary.tiers.inner.observations
        .concat(smokeSummary.tiers.outer.observations)
        .forEach((obs) => {
          const rows = evidence.attempts.filter((row) => {
            return (
              row.slot.pairId === obs.pairId &&
              row.attemptGroup === obs.attemptGroup
            );
          });
          const groups = new Set(
            rows.map((row) => {
              return row.attemptGroup;
            }),
          );
          validByPair.set(obs.pairId, groups);
        });
      const mixedGroupPairs = [...validByPair.values()].filter((groups) => {
        return groups.size !== 1;
      }).length;
      expect(mixedGroupPairs).toBe(0);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects changed pins, stale lock ownership, unowned scratch, and run before both smoke gates", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-guards-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign } = await _seedCalibratedCampaign({ out });
      const ollama = _makeFakeOllama([]);

      // 1. Reject `run` before smoke gates pass.
      await expect(
        executePairs({
          out,
          phase: "run",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: ollama,
        }),
      ).rejects.toThrow(/L3|smoke/i);

      // 2. Reject stale lock ownership (never silently deletes stale lock).
      await writeFile(
        lockPath,
        `${JSON.stringify({
          pid: 999999,
          runId: "run-other999",
          token: "a".repeat(32),
          acquiredAtUtc: "2026-12-19T00:00:00.000Z",
        })}\n`,
        { mode: 0o600 },
      );
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: ollama,
        }),
      ).rejects.toThrow(/lock/i);
      expect((await lstat(lockPath)).isFile()).toBe(true);
      await rm(lockPath);

      // 3. Reject unowned scratch in sibling scratch root without deleting it.
      const runtimeDir = resolveSiblingRuntimeDir(out);
      const foreignScratch = join(runtimeDir, "scratch", "unowned-dir");
      await mkdir(foreignScratch, { recursive: true, mode: 0o700 });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/scratch/i);
      expect((await lstat(foreignScratch)).isDirectory()).toBe(true);
      await rm(foreignScratch, { recursive: true, force: true });

      // 4. Reject outer smoke without actual Harbor verifier execution.
      const noVerifierSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: ollama,
        runInnerSlot: async (ctx) => {
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (ctx) => {
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "no_verifier_tests",
          });
        },
      });
      expect(noVerifierSummary.completedPairs).toBe(1);
      expect(noVerifierSummary.exitCode).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("pending");

      // 5. Reject changed pins (tampered cleanInputHashes).
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...campaign,
          cleanInputHashes: {
            ...campaign.cleanInputHashes,
            scheduleManifest: "f".repeat(64),
          },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/pin|drift|hash/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("halts on fault, preserves history, repairs in new group, and completes all 11 pairs with exact tier counts", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-full-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await _seedCalibratedCampaign({ out });
      const ollamaCalls: string[] = [];
      const ollama = _makeFakeOllama(ollamaCalls);
      let nativeReportCalls = 0;

      // Smoke completes both smoke pairs.
      const smokeSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: ollama,
        runInnerSlot: async (ctx) => {
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          nativeReportCalls += 1;
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (ctx) => {
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "loss",
          });
        },
      });
      expect(smokeSummary.completedPairs).toBe(2);
      expect(nativeReportCalls).toBe(2);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");

      // Run hits a fault on Pair 3 (`stable-dedupe`, BA) arm 1 and stops immediately.
      const executedBeforeFault: string[] = [];
      const faultSummary = await executePairs({
        out,
        phase: "run",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: ollama,
        runInnerSlot: async (ctx) => {
          executedBeforeFault.push(
            `${ctx.slot.pairId}:${ctx.slot.arm}:g${ctx.attemptGroup}`,
          );
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode:
              ctx.slot.pairId === "inner-r1-02-stable-dedupe"
                ? "fault"
                : "pass",
          });
        },
        runInnerReport: async () => {
          nativeReportCalls += 1;
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (ctx) => {
          executedBeforeFault.push(
            `${ctx.slot.pairId}:${ctx.slot.arm}:g${ctx.attemptGroup}`,
          );
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "pass",
          });
        },
      });
      expect(executedBeforeFault).toEqual([
        "inner-r1-02-stable-dedupe:magpie-legacy:g1",
      ]);
      expect(faultSummary.complete).toBe(false);
      expect(faultSummary.exitCode).toBe(1);
      expect(faultSummary.reasonCodes).toContain("transport_failed");

      // Resume after repair: reruns `stable-dedupe` as group 2 in exact BA order,
      // never replays valid pairs, and completes all 11 pairs (8 inner, 3 outer).
      const resumedSlots: string[] = [];
      const fullSummary = await executePairs({
        out,
        phase: "run",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: ollama,
        runInnerSlot: async (ctx) => {
          resumedSlots.push(
            `${ctx.slot.pairId}:${ctx.slot.arm}:g${ctx.attemptGroup}`,
          );
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          nativeReportCalls += 1;
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (ctx) => {
          resumedSlots.push(
            `${ctx.slot.pairId}:${ctx.slot.arm}:g${ctx.attemptGroup}`,
          );
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "pass",
          });
        },
      });

      expect(resumedSlots.slice(0, 2)).toEqual([
        "inner-r1-02-stable-dedupe:magpie-legacy:g2",
        "inner-r1-02-stable-dedupe:bare-pi:g2",
      ]);
      expect(resumedSlots.length).toBe(18);
      expect(fullSummary.complete).toBe(true);
      expect(fullSummary.exitCode).toBe(0);
      expect(fullSummary.completedPairs).toBe(11);
      expect(fullSummary.tiers.inner.validPairs).toBe(8);
      expect(fullSummary.tiers.outer.validPairs).toBe(3);
      expect(fullSummary.tiers.inner.armA.attempts).toBe(8);
      expect(fullSummary.tiers.inner.armB.attempts).toBe(8);
      expect(fullSummary.tiers.outer.armA.attempts).toBe(3);
      expect(fullSummary.tiers.outer.armB.attempts).toBe(3);
      expect(fullSummary.invalidGroups.length).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L4).toBe("passed");

      // Scratch dir has zero leftover owned scratch and lock file is released.
      const runtimeDir = resolveSiblingRuntimeDir(out);
      const remainingScratch = await readdir(join(runtimeDir, "scratch")).catch(
        () => {
          return [];
        },
      );
      expect(remainingScratch).toEqual([]);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
