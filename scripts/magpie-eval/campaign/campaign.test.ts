import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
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
import { sha256Hex } from "../baseline/baseline.ts";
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
import { loadFixture, stagePublicFixture } from "../fixtures/fixtures.ts";
import type { RunInnerOptions } from "../inner/inner.ts";
import type { RunOuterOptions } from "../outer/outer.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { SUPERVISOR_UID_GID } from "../supervisor/docker.ts";
import type { SupervisorDockerDriver } from "../supervisor/docker.ts";
import { acquireMachineLock, runSlot } from "../supervisor/supervisor.ts";
import type { OllamaResidencyClient } from "../supervisor/supervisor.ts";
import { executePairs } from "./campaign.ts";
import {
  buildInnerComposeEnv,
  buildInnerComposeOverrideYaml,
  provisionInnerContainer,
} from "./innerContainer.ts";
import {
  assertCampaignPinsUnchanged,
  assertMachineLockClearOrOwned,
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
      return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
    },
    listRunning: async () => {
      calls.push("ps");
      return running
        ? [
            {
              name: "inkling-2-mini-128k:latest",
              digest: DIG_B,
              contextLength: 131072,
            },
          ]
        : [];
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
  const canonicalOut = await realpath(options.out);
  const runtimeDir = resolveSiblingRuntimeDir(canonicalOut);
  const stagedDir = join(runtimeDir, "staged");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await mkdir(stagedDir, { recursive: true, mode: 0o755 });
  await writeFile(
    join(stagedDir, "cache-manifest.json"),
    `${JSON.stringify({ schemaVersion: 1, runId: campaign.runId, entries: {} }, undefined, 2)}\n`,
    { mode: 0o600 },
  );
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

  it("rejects unverified outer smoke pair in recovery and missing arm resource pins", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-rec-i1i2-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign, bareId, legacyId } = await _seedCalibratedCampaign({
        out,
      });
      const allSlots = buildSchedule(campaign.contractId, { root: REPO_ROOT });
      const innerSlotA = allSlots[0]!;
      const innerSlotB = allSlots[1]!;
      const outerSlotA = allSlots[2]!;
      const outerSlotB = allSlots[3]!;
      // Persist valid inner smoke pair + outer smoke pair that passes normalizePairRows
      // (valid: true, grade.complete: true) yet lacks actual Harbor verifier execution (collected: 0).
      const innerA = _buildSyntheticAttempt({
        campaignId: campaign.runId,
        slot: innerSlotA,
        configId: bareId,
        attemptGroup: 1,
        actualOrder: 1,
        mode: "pass",
      });
      const innerB = _buildSyntheticAttempt({
        campaignId: campaign.runId,
        slot: innerSlotB,
        configId: legacyId,
        attemptGroup: 1,
        actualOrder: 2,
        mode: "pass",
      });
      const unverifiedOuterA: Attempt = {
        ..._buildSyntheticAttempt({
          campaignId: campaign.runId,
          slot: outerSlotA,
          configId: bareId,
          attemptGroup: 1,
          actualOrder: 3,
          mode: "loss",
        }),
        grade: {
          nativeRunId: "harbor-job-0001",
          nativeGradeOrTrialId: "trial-out-0001",
          collected: _obs(0),
          passed: _obs(0),
          failed: _obs(0),
          verifierStatus: "failed",
          outcome: "fail",
          reward: 0,
          timedPass: false,
          successAfterTimeout: false,
          complete: true,
          reasonCodes: ["task_failed"],
        },
      };
      const unverifiedOuterB: Attempt = {
        ...unverifiedOuterA,
        slot: outerSlotB,
        configId: legacyId,
        actualOrder: 4,
      };
      await [innerA, innerB, unverifiedOuterA, unverifiedOuterB].reduce(
        async (prev, row) => {
          await prev;
          await saveEvidence({ out, kind: "attempt", value: row });
        },
        Promise.resolve(),
      );

      // I1: recovery must NOT mark the unverified outer smoke pair complete, so smoke
      // reruns it in attemptGroup 2 rather than deadlocking with L3 pending.
      const recovered = await recoverCampaign(out, {
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
      });
      expect(recovered.gates.L3).toBe("pending");

      const executedOuterGroups: number[] = [];
      const smokeSummary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: _makeFakeOllama([]),
        runOuterSlot: async (ctx) => {
          executedOuterGroups.push(ctx.attemptGroup);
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
      expect(executedOuterGroups).toEqual([2, 2]);
      expect(smokeSummary.completedPairs).toBe(2);
      expect((await readEvidence(out)).campaign.gates.L3).toBe("passed");

      // I2: recovery must reject attempts when an arm is missing from resources.json.
      const loaded = await readEvidence(out);
      await saveEvidence({
        out,
        kind: "resources",
        value: loaded.resources.filter((item) => {
          return item.arm === "bare-pi";
        }),
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/configId|resource|pin/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("forwards campaignLock and residency reload state, provisions/tears down inner container, and surfaces native report faults", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-c1c2c3-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await _seedCalibratedCampaign({ out });
      // Fake Ollama that evicts model between slot 1 and slot 2 to trigger a mid-campaign reload.
      let running = false;
      let slotCounter = 0;
      const reloadOllama: OllamaResidencyClient = {
        listTags: async () => {
          return [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }];
        },
        listRunning: async () => {
          return running
            ? [
                {
                  name: "inkling-2-mini-128k:latest",
                  digest: DIG_B,
                  contextLength: 131072,
                },
              ]
            : [];
        },
        warmModel: async () => {
          running = true;
        },
      };

      const seenContexts: Array<{
        hasLock: boolean;
        lockPathMatches: boolean;
        hasUpstream: boolean;
        previouslyWarm: boolean;
      }> = [];
      const seenReportUvCaches: string[] = [];

      const summary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        upstream: new URL("http://127.0.0.1:11434"),
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: reloadOllama,
        runInnerSlot: async (ctx) => {
          slotCounter += 1;
          const anyCtx = ctx as Record<string, unknown>;
          const lock = anyCtx["campaignLock"] as
            | { lockPath?: string }
            | undefined;
          seenContexts.push({
            hasLock: lock !== undefined,
            lockPathMatches: lock?.lockPath === lockPath,
            hasUpstream: anyCtx["upstream"] instanceof URL,
            previouslyWarm: Boolean(anyCtx["previouslyWarm"]),
          });
          if (slotCounter === 1) {
            // Evict model after slot 1 finishes so slot 2 must reload it!
            running = false;
          }
          return _buildSyntheticAttempt({
            campaignId: ctx.campaignId,
            slot: ctx.slot,
            configId: ctx.configId,
            attemptGroup: ctx.attemptGroup,
            actualOrder: ctx.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async (ctx) => {
          const anyCtx = ctx as Record<string, unknown>;
          seenReportUvCaches.push(String(anyCtx["uvCacheDir"] ?? ""));
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        runOuterSlot: async (ctx) => {
          const anyCtx = ctx as Record<string, unknown>;
          const lock = anyCtx["campaignLock"] as
            | { lockPath?: string }
            | undefined;
          seenContexts.push({
            hasLock: lock !== undefined,
            lockPathMatches: lock?.lockPath === lockPath,
            hasUpstream: anyCtx["upstream"] instanceof URL,
            previouslyWarm: Boolean(anyCtx["previouslyWarm"]),
          });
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

      // C1: lock + upstream + previouslyWarm forwarded to both inner and outer slots.
      expect(seenContexts.length).toBe(4);
      expect(
        seenContexts.every((item) => {
          return item.hasLock && item.lockPathMatches && item.hasUpstream;
        }),
      ).toBe(true);
      expect(summary.completedPairs).toBe(2);

      // C1: slot 2 reload state is preserved on persisted attempt (not overwritten as false).
      const persisted = await readEvidence(out);
      expect(persisted.attempts[0]?.warmState).toBe("warm");
      expect(persisted.attempts[0]?.reloaded).toBe(false);
      expect(persisted.attempts[1]?.warmState).toBe("reloaded");
      expect(persisted.attempts[1]?.reloaded).toBe(true);

      // C3: uvCacheDir passed to inner native report points to staged smevals-cache.
      expect(seenReportUvCaches.length).toBe(2);
      expect(
        seenReportUvCaches.every((dir) => {
          return dir.endsWith(join("uv-tools", "smevals-cache"));
        }),
      ).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("halts with grader_failed when native inner report fails instead of swallowing error", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-repfail-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await _seedCalibratedCampaign({ out });
      const summary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: _makeFakeOllama([]),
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
          throw new Error("uvx offline smevals report failed");
        },
      });
      expect(summary.complete).toBe(false);
      expect(summary.exitCode).toBe(1);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("grader_failed");
      const persisted = await readEvidence(out);
      expect(persisted.attempts.length).toBe(1);
      expect(persisted.attempts[0]?.valid).toBe(false);
      expect(persisted.attempts[0]?.invalidationReasons).toContain(
        "grader_failed",
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("provisions and tears down isolated inner Compose stack in default slot executors and wires shared lock", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-innerctr-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await _seedCalibratedCampaign({ out });
      const dockerCalls: Array<{
        command: string;
        argv: readonly string[];
        env: Readonly<Record<string, string>>;
        hasInput: boolean;
      }> = [];
      const capturedInnerOpts: RunInnerOptions[] = [];
      const capturedOuterOpts: RunOuterOptions[] = [];

      const summary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        upstream: new URL("http://127.0.0.1:11434"),
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: _makeFakeOllama([]),
        provisionInnerContainer: (opts) => {
          return provisionInnerContainer({
            ...opts,
            execCommand: async (inv) => {
              dockerCalls.push({
                command: inv.command,
                argv: inv.argv,
                env: inv.env,
                hasInput: inv.input !== undefined,
              });
              if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
                return { stdout: "sup-cid-001\n", stderr: "" };
              }
              if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                return { stdout: "task-cid-001\n", stderr: "" };
              }
              if (inv.argv.includes("inspect")) {
                return { stdout: "true\n", stderr: "" };
              }
              return { stdout: "", stderr: "" };
            },
          });
        },
        invokeRunInner: async (innerOpts) => {
          capturedInnerOpts.push(innerOpts);
          // Exercise real fixture staging + syncFixtureToContainer callback!
          const fixture = await loadFixture(innerOpts.slot.task, REPO_ROOT);
          await stagePublicFixture({
            fixture,
            destination: innerOpts.containerWorkDir!,
          });
          await innerOpts.syncFixtureToContainer!({
            fixture,
            stagedHostDir: innerOpts.containerWorkDir!,
            containerId: innerOpts.containerId!,
          });
          return _buildSyntheticAttempt({
            campaignId: innerOpts.campaignId!,
            slot: innerOpts.slot,
            configId: innerOpts.configId!,
            attemptGroup: innerOpts.attemptGroup!,
            actualOrder: innerOpts.actualOrder!,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        invokeRunOuter: async (outerOpts) => {
          capturedOuterOpts.push(outerOpts);
          return _buildSyntheticAttempt({
            campaignId: outerOpts.campaignId!,
            slot: outerOpts.slot,
            configId: outerOpts.configId!,
            attemptGroup: outerOpts.attemptGroup!,
            actualOrder: outerOpts.actualOrder!,
            mode: "pass",
          });
        },
      });

      expect(summary.completedPairs).toBe(2);
      expect(capturedInnerOpts.length).toBe(2);
      expect(capturedOuterOpts.length).toBe(2);

      // Verify C1 + C2 wiring on inner default slot executor.
      capturedInnerOpts.forEach((opts) => {
        expect(opts.containerId).toBe("task-cid-001");
        expect(opts.containerWorkDir).toBeDefined();
        expect(opts.syncFixtureToContainer).toBeDefined();
        expect(opts.slotOptions?.campaignLock?.lockPath).toBe(lockPath);
        expect(opts.slotOptions?.expectedImageDigest).toBe(DIG_A);
        expect(opts.slotOptions?.isolationProfile).toBe("inner");
        expect(opts.slotOptions?.relayListenHost).toBe("0.0.0.0");
        expect(opts.slotOptions?.relayListenPort).toBeGreaterThan(0);
        expect(opts.slotOptions?.relayAuthToken?.length).toBe(48);
        expect(opts.slotOptions?.previouslyWarm).toBe(true);
      });

      // Verify C1 wiring on outer default slot executor.
      capturedOuterOpts.forEach((opts) => {
        expect(opts.slotOptions?.campaignLock?.lockPath).toBe(lockPath);
        expect(opts.slotOptions?.upstream?.origin).toBe(
          "http://127.0.0.1:11434",
        );
        expect(opts.slotOptions?.ollamaClient).toBeDefined();
        expect(opts.slotOptions?.previouslyWarm).toBe(true);
        expect(opts.uvCacheDir).toContain(join("uv-tools", "harbor-cache"));
      });

      // Verify Compose up/down/exec sequence + UID-10001 fixture population + teardown.
      const upSupCalls = dockerCalls.filter((c) => {
        return c.argv.includes("up") && c.argv.includes("supervisor");
      });
      const upTaskCalls = dockerCalls.filter((c) => {
        return c.argv.includes("up") && c.argv.includes("task");
      });
      const downCalls = dockerCalls.filter((c) => {
        return c.argv.includes("down") && c.argv.includes("-v");
      });
      const syncCalls = dockerCalls.filter((c) => {
        return c.argv.includes("10001:10001") && c.hasInput;
      });
      expect(upSupCalls.length).toBe(2);
      expect(upTaskCalls.length).toBe(2);
      expect(downCalls.length).toBe(2);
      expect(syncCalls.length).toBe(2);
      expect(upSupCalls[0]?.env["MAGPIE_TASK_IMAGE"]).toBe(DIG_A);
      expect(upSupCalls[0]?.env["MAGPIE_SUPERVISOR_IMAGE"]).toBe(DIG_B);

      // Verify compose override & env helpers directly.
      const overrideYaml = buildInnerComposeOverrideYaml();
      expect(overrideYaml).toContain("pull_policy: never");
      expect(overrideYaml).toContain(
        "/app:rw,nosuid,nodev,mode=0755,uid=10001,gid=10001",
      );
      const sampleEnv = buildInnerComposeEnv({
        composeHome: "/tmp/h",
        taskImage: DIG_A,
        supervisorImage: DIG_B,
        stagedRuntime: "/tmp/rt",
        stagedNode: "/tmp/bin",
        arm: "bare-pi",
        upstreamOrigin: "http://127.0.0.1:11434",
        relayPort: 19999,
        relayAuthToken: "a".repeat(48),
      });
      expect(sampleEnv["MAGPIE_RELAY_PORT"]).toBe("19999");

      // Verify cleanup still runs in finally when runInner throws!
      const outErr = join(sandbox, "campaign-err");
      await _seedCalibratedCampaign({ out: outErr });
      let teardownCalled = 0;
      await expect(
        executePairs({
          out: outErr,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          provisionInnerContainer: async () => {
            return {
              containerId: "task-err-cid",
              containerWorkDir: join(sandbox, "unused-work"),
              relayPort: 18888,
              relayAuthToken: "b".repeat(48),
              projectName: "magpie-inner-err",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                teardownCalled += 1;
              },
            };
          },
          invokeRunInner: async () => {
            throw new Error("simulated inner slot failure");
          },
        }),
      ).rejects.toThrow("simulated inner slot failure");
      expect(teardownCalled).toBe(1);

      // Verify C1 directly against REAL runSlot() using the forwarded campaignLock (zero deadlock!).
      const outLockTest = join(sandbox, "campaign-real-lock");
      await _seedCalibratedCampaign({ out: outLockTest });
      const fakeDriver: SupervisorDockerDriver = {
        inspectContainer: async () => {
          return {
            id: "cid-lock-test",
            imageDigest: DIG_A,
            networkMode: "none",
            user: SUPERVISOR_UID_GID,
            privileged: false,
            capDrop: ["ALL"],
            capAdd: [],
            securityOpt: ["no-new-privileges:true"],
            mounts: [
              {
                source: "/var/lib/m2/runtime",
                destination: "/opt/m2/workspace",
                readOnly: true,
              },
              {
                source: "/var/lib/m2/node",
                destination: "/opt/m2/bin",
                readOnly: true,
              },
              {
                source: "slot-relay-lock",
                destination: "/run/m2/relay",
                readOnly: false,
              },
            ],
          };
        },
        verifyWorkerCgroup: async () => {},
        execInWorkerCgroup: () => {
          return {
            exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
          };
        },
        freezeWorkerCgroup: async () => {},
        killWorkerCgroup: async () => {
          return { confirmed: true };
        },
        unfreezeWorkerCgroup: async () => {},
      };
      let realRunSlotRan = false;
      await executePairs({
        out: outLockTest,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: _makeFakeOllama([]),
        provisionInnerContainer: async () => {
          return {
            containerId: "cid-lock-test",
            containerWorkDir: join(sandbox, "unused-lock-work"),
            relayPort: 0,
            relayAuthToken: "c".repeat(48),
            projectName: "magpie-inner-lock",
            syncFixtureToContainer: async () => {},
            cleanup: async () => {},
          };
        },
        invokeRunInner: async (innerOpts) => {
          if (!realRunSlotRan) {
            const slotRes = await runSlot({
              ...innerOpts.slotOptions,
              slot: innerOpts.slot,
              containerId: innerOpts.containerId!,
              input: Buffer.from("Reply OK.", "utf8"),
              startNs: process.hrtime.bigint(),
              driver: fakeDriver,
              skipBaselineVerify: true,
              repoRoot: REPO_ROOT,
            });
            expect(slotRes.stopConfirmed).toBe(true);
            realRunSlotRan = true;
          }
          return _buildSyntheticAttempt({
            campaignId: innerOpts.campaignId!,
            slot: innerOpts.slot,
            configId: innerOpts.configId!,
            attemptGroup: innerOpts.attemptGroup!,
            actualOrder: innerOpts.actualOrder!,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        invokeRunOuter: async (outerOpts) => {
          return _buildSyntheticAttempt({
            campaignId: outerOpts.campaignId!,
            slot: outerOpts.slot,
            configId: outerOpts.configId!,
            attemptGroup: outerOpts.attemptGroup!,
            actualOrder: outerOpts.actualOrder!,
            mode: "pass",
          });
        },
      });
      expect(realRunSlotRan).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails closed on omitted sourceHashes, sanitizes tampered pair-markers errors, and rejects conflicting arm configIds with zero attempts", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-rec-hardening-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      const { campaign } = await _seedCalibratedCampaign({ out });

      // I4: omitted sourceHashes MUST fail closed (never silently skip).
      const withoutSourceHashes = { ...campaign };
      delete withoutSourceHashes.sourceHashes;
      await expect(
        assertCampaignPinsUnchanged(
          withoutSourceHashes,
          REPO_ROOT,
          _verifyCachedBaseline,
        ),
      ).rejects.toThrow(/sourceHashes|pin/i);
      await saveEvidence({
        out,
        kind: "campaign",
        value: withoutSourceHashes,
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/sourceHashes|pin/i);

      // Restore valid campaign for I5 and M5 checks.
      await saveEvidence({ out, kind: "campaign", value: campaign });

      // I5: tampered pair-markers.json with unknown secret key/value must NOT leak to error.
      const runtimeDir = resolveSiblingRuntimeDir(out);
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      const markerPath = join(runtimeDir, "pair-markers.json");
      await writeFile(
        markerPath,
        JSON.stringify({
          schemaVersion: 1,
          runId: campaign.runId,
          completedPairs: {},
          invalidGroups: {},
          LEAKED_KEY_9911: "SECRET_VALUE_8822",
        }),
        { mode: 0o600 },
      );
      let unknownKeyErr = "";
      try {
        await recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        });
      } catch (error: unknown) {
        unknownKeyErr = error instanceof Error ? error.message : String(error);
      }
      expect(unknownKeyErr).toMatch(/pair-markers\.json|unknown_key/i);
      expect(unknownKeyErr).not.toContain("LEAKED_KEY_9911");
      expect(unknownKeyErr).not.toContain("SECRET_VALUE_8822");

      // I5: corrupt JSON pair-markers.json must NOT leak raw JSON token/secret.
      await writeFile(markerPath, '{ "bad": "CORRUPT_SECRET_7733"', {
        mode: 0o600,
      });
      let corruptJsonErr = "";
      try {
        await recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        });
      } catch (error: unknown) {
        corruptJsonErr = error instanceof Error ? error.message : String(error);
      }
      expect(corruptJsonErr).toMatch(/invalid json/i);
      expect(corruptJsonErr).not.toContain("CORRUPT_SECRET_7733");
      await rm(markerPath, { force: true });

      // M5: conflicting arm configId entries in resources.json fail even when attempts.length === 0.
      const loaded = await readEvidence(out);
      const bareResource = loaded.resources.find((item) => {
        return item.arm === "bare-pi";
      })!;
      await saveEvidence({
        out,
        kind: "resources",
        value: [
          ...loaded.resources,
          { ...bareResource, configId: "f".repeat(64) },
        ],
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/conflicting.*configId/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles signal-triggered teardown in order, keeps lock on failed teardown, verifies staged cache, polls task loopback, retries EADDRINUSE, validates Ollama JSON with Zod, and preserves primary error", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-batch6-fixes-")),
    );
    const seedValidCache = async (
      outDir: string,
      runId: string,
    ): Promise<string> => {
      const runtimeDir = resolveSiblingRuntimeDir(outDir);
      const stagedDir = join(runtimeDir, "staged");
      await mkdir(stagedDir, { recursive: true, mode: 0o755 });
      await writeFile(
        join(stagedDir, "cache-manifest.json"),
        `${JSON.stringify({ schemaVersion: 1, runId, entries: {} }, undefined, 2)}\n`,
        { mode: 0o600 },
      );
      return stagedDir;
    };

    try {
      // I1: SIGINT stops active container stack BEFORE deleting scratch,
      // latches against concurrent SIGTERM, and releases lock once confirmed.
      const outSigOk = join(sandbox, "campaign-sig-ok");
      const lockSigOk = join(sandbox, "sig-ok.lock");
      const { campaign: sigCampaign } = await _seedCalibratedCampaign({
        out: outSigOk,
      });
      await seedValidCache(outSigOk, sigCampaign.runId);
      const events: string[] = [];
      let releaseTeardown: (() => void) | undefined;
      const signalExitCalled: NodeJS.Signals[] = [];
      let scratchDirSeen = "";
      let abortSlot: ((error: Error) => void) | undefined;

      const sigDonePromise = new Promise<void>((resolveDone) => {
        const runPromise = executePairs({
          out: outSigOk,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSigOk,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          onSignalExit: (sig) => {
            signalExitCalled.push(sig);
            events.push(`exit:${sig}`);
            abortSlot?.(new Error("interrupted"));
            resolveDone();
          },
          provisionInnerContainer: async (opts) => {
            scratchDirSeen = dirname(opts.workRoot);
            return {
              containerId: "sig-cid-1",
              containerWorkDir: join(opts.workRoot, "fixture-public"),
              relayPort: 19001,
              relayAuthToken: "a".repeat(48),
              projectName: "magpie-inner-sig",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                events.push("cleanup-start");
                // Scratch directory MUST still exist while container cleanup runs!
                const scratchExists = await lstat(scratchDirSeen)
                  .then(() => {
                    return true;
                  })
                  .catch(() => {
                    return false;
                  });
                events.push(`scratch-during-cleanup:${String(scratchExists)}`);
                await new Promise<void>((resolveWait) => {
                  releaseTeardown = resolveWait;
                });
                events.push("cleanup-end");
              },
            };
          },
          invokeRunInner: () => {
            return new Promise<Attempt>((_resolve, reject) => {
              abortSlot = reject;
              // Trigger SIGINT, then immediately trigger SIGTERM to verify re-entrancy latch.
              queueMicrotask(() => {
                process.emit("SIGINT", "SIGINT");
                process.emit("SIGTERM", "SIGTERM");
                setTimeout(() => {
                  releaseTeardown?.();
                }, 20);
              });
            });
          },
        });
        runPromise.catch(() => {});
      });

      await sigDonePromise;
      expect(signalExitCalled).toEqual(["SIGINT"]);
      expect(events).toEqual([
        "cleanup-start",
        "scratch-during-cleanup:true",
        "cleanup-end",
        "exit:SIGINT",
      ]);
      // Scratch dir removed and machine lock released after confirmed teardown!
      await expect(lstat(scratchDirSeen)).rejects.toThrow();
      await expect(lstat(lockSigOk)).rejects.toThrow();

      // I1 failure path: if container teardown fails on SIGINT, lock MUST remain on disk!
      const outSigFail = join(sandbox, "campaign-sig-fail");
      const lockSigFail = join(sandbox, "sig-fail.lock");
      const { campaign: sigFailCampaign } = await _seedCalibratedCampaign({
        out: outSigFail,
      });
      await seedValidCache(outSigFail, sigFailCampaign.runId);
      let abortFailSlot: ((error: Error) => void) | undefined;
      await new Promise<void>((resolveDone) => {
        const runPromise = executePairs({
          out: outSigFail,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSigFail,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          onSignalExit: () => {
            abortFailSlot?.(new Error("interrupted"));
            resolveDone();
          },
          provisionInnerContainer: async (opts) => {
            return {
              containerId: "sig-cid-fail",
              containerWorkDir: join(opts.workRoot, "fixture-public"),
              relayPort: 19002,
              relayAuthToken: "b".repeat(48),
              projectName: "magpie-inner-sigfail",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                throw new Error("docker daemon hung during teardown");
              },
            };
          },
          invokeRunInner: () => {
            return new Promise<Attempt>((_resolve, reject) => {
              abortFailSlot = reject;
              queueMicrotask(() => {
                process.emit("SIGINT", "SIGINT");
              });
            });
          },
        });
        runPromise.catch(() => {});
      });
      // Lock MUST still exist because teardown failed!
      expect((await lstat(lockSigFail)).isFile()).toBe(true);
      await rm(lockSigFail, { force: true });

      // I3: missing cache-manifest.json fails executePairs BEFORE dispatching any slot.
      const outNoCache = join(sandbox, "campaign-no-cache");
      const lockNoCache = join(sandbox, "no-cache.lock");
      await _seedCalibratedCampaign({ out: outNoCache });
      await rm(resolveSiblingRuntimeDir(outNoCache), {
        recursive: true,
        force: true,
      });
      let dispatchedSlots = 0;
      await expect(
        executePairs({
          out: outNoCache,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockNoCache,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          runInnerSlot: async (ctx) => {
            dispatchedSlots += 1;
            return _buildSyntheticAttempt({
              campaignId: ctx.campaignId,
              slot: ctx.slot,
              configId: ctx.configId,
              attemptGroup: ctx.attemptGroup,
              actualOrder: ctx.actualOrder,
              mode: "pass",
            });
          },
        }),
      ).rejects.toThrow(/staged cache|cache-manifest/i);
      expect(dispatchedSlots).toBe(0);

      // I6: provisionInnerContainer polls task health + 127.0.0.1:11434 and bails early on exited task.
      const workDirExit = join(sandbox, "work-exit");
      await mkdir(workDirExit, { recursive: true, mode: 0o700 });
      const { campaign: ctrCampaign } = await _seedCalibratedCampaign({
        out: join(sandbox, "campaign-ctr"),
      });
      const firstInnerSlot = buildSchedule(ctrCampaign.contractId, {
        root: REPO_ROOT,
      })[0]!;
      let exitDownCalled = 0;
      const startMs = Date.now();
      await expect(
        provisionInnerContainer({
          slot: firstInnerSlot,
          campaign: ctrCampaign,
          stagedCacheDir: join(sandbox, "staged-unused"),
          repoRoot: REPO_ROOT,
          workRoot: workDirExit,
          upstream: new URL("http://127.0.0.1:11434"),
          execCommand: async (inv) => {
            if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
              return { stdout: "sup-cid-exit\n", stderr: "" };
            }
            if (inv.argv.includes("ps") && inv.argv.includes("task")) {
              return { stdout: "task-cid-exit\n", stderr: "" };
            }
            if (inv.argv.includes("inspect")) {
              return { stdout: "false\n", stderr: "" };
            }
            if (inv.argv.includes("down")) {
              exitDownCalled += 1;
            }
            return { stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/exited|not running/i);
      expect(Date.now() - startMs).toBeLessThan(3_000);
      expect(exitDownCalled).toBe(1);

      // I6: task loopback probe retries ECONNREFUSED until 127.0.0.1:11434 binds.
      const workDirRetry = join(sandbox, "work-retry");
      await mkdir(workDirRetry, { recursive: true, mode: 0o700 });
      let taskLoopbackChecks = 0;
      const readyHandle = await provisionInnerContainer({
        slot: firstInnerSlot,
        campaign: ctrCampaign,
        stagedCacheDir: join(sandbox, "staged-unused"),
        repoRoot: REPO_ROOT,
        workRoot: workDirRetry,
        upstream: new URL("http://127.0.0.1:11434"),
        execCommand: async (inv) => {
          if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
            return { stdout: "sup-cid-retry\n", stderr: "" };
          }
          if (inv.argv.includes("ps") && inv.argv.includes("task")) {
            return { stdout: "task-cid-retry\n", stderr: "" };
          }
          if (inv.argv.includes("inspect")) {
            return { stdout: "true\n", stderr: "" };
          }
          if (
            inv.argv.includes("exec") &&
            inv.argv.includes("task-cid-retry")
          ) {
            taskLoopbackChecks += 1;
            if (taskLoopbackChecks === 1) {
              throw new Error("ECONNREFUSED");
            }
          }
          return { stdout: "", stderr: "" };
        },
      });
      expect(taskLoopbackChecks).toBe(2);
      await readyHandle.cleanup();

      // I6 + M4: _defaultRunInnerSlot retries EADDRINUSE on startup, AND preserves primary error over cleanup error!
      const outRetryPort = join(sandbox, "campaign-eaddrinuse");
      const lockRetryPort = join(sandbox, "eaddrinuse.lock");
      const { campaign: retryCampaign } = await _seedCalibratedCampaign({
        out: outRetryPort,
      });
      await seedValidCache(outRetryPort, retryCampaign.runId);
      let provisionCount = 0;
      let retryCleanupCount = 0;
      const summaryRetry = await executePairs({
        out: outRetryPort,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath: lockRetryPort,
        verifyRepoBaseline: _verifyCachedBaseline,
        ollamaClient: _makeFakeOllama([]),
        provisionInnerContainer: async (opts) => {
          provisionCount += 1;
          const idx = provisionCount;
          return {
            containerId: `cid-retry-${idx}`,
            containerWorkDir: join(opts.workRoot, `fixture-${idx}`),
            relayPort: 20_000 + idx,
            relayAuthToken: "c".repeat(48),
            projectName: `magpie-inner-r-${idx}`,
            syncFixtureToContainer: async () => {},
            cleanup: async () => {
              retryCleanupCount += 1;
            },
          };
        },
        invokeRunInner: async (innerOpts) => {
          if (provisionCount === 1) {
            throw Object.assign(new Error("listen EADDRINUSE"), {
              code: "EADDRINUSE",
            });
          }
          return _buildSyntheticAttempt({
            campaignId: innerOpts.campaignId!,
            slot: innerOpts.slot,
            configId: innerOpts.configId!,
            attemptGroup: innerOpts.attemptGroup!,
            actualOrder: innerOpts.actualOrder!,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        invokeRunOuter: async (outerOpts) => {
          return _buildSyntheticAttempt({
            campaignId: outerOpts.campaignId!,
            slot: outerOpts.slot,
            configId: outerOpts.configId!,
            attemptGroup: outerOpts.attemptGroup!,
            actualOrder: outerOpts.actualOrder!,
            mode: "pass",
          });
        },
      });
      expect(summaryRetry.completedPairs).toBe(2);
      // 2 inner slots + 1 retry on EADDRINUSE = 3 provisions and 3 cleanups!
      expect(provisionCount).toBe(3);
      expect(retryCleanupCount).toBe(3);

      // M4: primary invokeRunInner error is NOT masked when cleanup() also throws.
      const outMask = join(sandbox, "campaign-mask");
      const lockMask = join(sandbox, "mask.lock");
      const { campaign: maskCampaign } = await _seedCalibratedCampaign({
        out: outMask,
      });
      await seedValidCache(outMask, maskCampaign.runId);
      await expect(
        executePairs({
          out: outMask,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockMask,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          provisionInnerContainer: async (opts) => {
            return {
              containerId: "cid-mask",
              containerWorkDir: join(opts.workRoot, "fixture-mask"),
              relayPort: 21_000,
              relayAuthToken: "d".repeat(48),
              projectName: "magpie-inner-mask",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                throw new Error("secondary cleanup error");
              },
            };
          },
          invokeRunInner: async () => {
            throw new Error("primary inner error");
          },
        }),
      ).rejects.toThrow("primary inner error");

      // I7: _createPinnedOllamaClient validates /api/tags JSON via Zod.
      const badOllama = createServer(
        (_req: IncomingMessage, res: ServerResponse) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ models: [{ name: 12345 }] }));
        },
      );
      await new Promise<void>((resolveListen) => {
        badOllama.listen(0, "127.0.0.1", () => {
          resolveListen();
        });
      });
      const badAddr = badOllama.address();
      if (badAddr === null || typeof badAddr === "string") {
        throw new Error("Expected TCP address.");
      }
      try {
        const outBadOllama = join(sandbox, "campaign-bad-ollama");
        const lockBadOllama = join(sandbox, "bad-ollama.lock");
        const { campaign: badOllamaCampaign } = await _seedCalibratedCampaign({
          out: outBadOllama,
        });
        await seedValidCache(outBadOllama, badOllamaCampaign.runId);
        await expect(
          executePairs({
            out: outBadOllama,
            phase: "smoke",
            repoRoot: REPO_ROOT,
            lockPath: lockBadOllama,
            upstream: new URL(`http://127.0.0.1:${badAddr.port}`),
            verifyRepoBaseline: _verifyCachedBaseline,
          }),
        ).rejects.toThrow(/invalid ollama/i);
      } finally {
        await new Promise<void>((resolveClose) => {
          badOllama.close(() => {
            resolveClose();
          });
        });
      }

      // M5: conflicting arm configId entries in resources.json fail executePairs before any slot.
      const outConflict = join(sandbox, "campaign-conflict");
      const lockConflict = join(sandbox, "conflict.lock");
      const { campaign: conflictCampaign } = await _seedCalibratedCampaign({
        out: outConflict,
      });
      await seedValidCache(outConflict, conflictCampaign.runId);
      const conflictLoaded = await readEvidence(outConflict);
      const bareRes = conflictLoaded.resources.find((item) => {
        return item.arm === "bare-pi";
      })!;
      await saveEvidence({
        out: outConflict,
        kind: "resources",
        value: [
          ...conflictLoaded.resources,
          { ...bareRes, configId: "e".repeat(64) },
        ],
      });
      await expect(
        executePairs({
          out: outConflict,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockConflict,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
        }),
      ).rejects.toThrow(/conflicting.*configId/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("canonicalizes the default machine lock path so acquireMachineLock and assertMachineLockClearOrOwned agree on macOS", async () => {
    const lock = await acquireMachineLock({ runId: "run-defaultlock01" });
    try {
      expect(lock.lockPath).toBe(await realpath(lock.lockPath));
      await expect(
        assertMachineLockClearOrOwned(undefined, lock),
      ).resolves.toBeUndefined();
    } finally {
      await lock.release();
    }
  });

  it("rejects same-name Ollama digest and active context drift in executePairs before dispatching slots (I3)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-i3-drift-")),
    );
    const out = join(sandbox, "campaign-i3");
    const lockPath = join(sandbox, "i3.lock");
    let tagsDigest = DIG_A;
    let psContextLength = 131072;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/tags") {
          res.end(
            JSON.stringify({
              models: [
                { name: "inkling-2-mini-128k:latest", digest: tagsDigest },
              ],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            models: [
              {
                name: "inkling-2-mini-128k:latest",
                digest: tagsDigest,
                context_length: psContextLength,
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => {
        resolveListen();
      });
    });
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    try {
      await _seedCalibratedCampaign({ out });
      let slotDispatches = 0;
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          upstream: new URL(`http://127.0.0.1:${addr.port}`),
          verifyRepoBaseline: _verifyCachedBaseline,
          runInnerSlot: async (ctx) => {
            slotDispatches += 1;
            return _buildSyntheticAttempt({
              campaignId: ctx.campaignId,
              slot: ctx.slot,
              configId: ctx.configId,
              attemptGroup: ctx.attemptGroup,
              actualOrder: ctx.actualOrder,
              mode: "pass",
            });
          },
        }),
      ).rejects.toThrow(/digest/i);
      expect(slotDispatches).toBe(0);

      tagsDigest = DIG_B;
      psContextLength = 32768;
      await expect(
        executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          upstream: new URL(`http://127.0.0.1:${addr.port}`),
          verifyRepoBaseline: _verifyCachedBaseline,
          runInnerSlot: async (ctx) => {
            slotDispatches += 1;
            return _buildSyntheticAttempt({
              campaignId: ctx.campaignId,
              slot: ctx.slot,
              configId: ctx.configId,
              attemptGroup: ctx.attemptGroup,
              actualOrder: ctx.actualOrder,
              mode: "pass",
            });
          },
        }),
      ).rejects.toThrow(/context/i);
      expect(slotDispatches).toBe(0);
    } finally {
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("registers teardown owners before first native/Compose side effect and awaits shutdown on signals during setup, execution, and verification (I9)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-i9-signals-")),
    );
    const seedCacheWithTask = async (
      outDir: string,
      runId: string,
    ): Promise<string> => {
      const runtimeDir = resolveSiblingRuntimeDir(outDir);
      const stagedDir = join(runtimeDir, "staged");
      const taskDir = join(stagedDir, "tasks", "constraints-scheduling");
      await mkdir(join(taskDir, "tests"), { recursive: true, mode: 0o755 });
      await mkdir(join(taskDir, "environment"), {
        recursive: true,
        mode: 0o755,
      });
      const instrBytes = Buffer.from("Solve constraints-scheduling.\n", "utf8");
      const testShBytes = Buffer.from("#!/bin/sh\n", "utf8");
      await writeFile(join(taskDir, "instruction.md"), instrBytes, {
        mode: 0o644,
      });
      await writeFile(join(taskDir, "tests", "test.sh"), testShBytes, {
        mode: 0o755,
      });
      await writeFile(
        join(stagedDir, "cache-manifest.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            runId,
            entries: {
              "tasks/constraints-scheduling/instruction.md": {
                sha256: sha256Hex(instrBytes),
                bytes: instrBytes.byteLength,
                mode: 0o644,
              },
              "tasks/constraints-scheduling/tests/test.sh": {
                sha256: sha256Hex(testShBytes),
                bytes: testShBytes.byteLength,
                mode: 0o755,
              },
            },
          },
          undefined,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      return stagedDir;
    };

    try {
      // 1. Signal during SETUP (inside provisionInnerContainer `compose up` before it returns!).
      const outSetup = join(sandbox, "campaign-i9-setup");
      const lockSetup = join(sandbox, "i9-setup.lock");
      const { campaign: setupCampaign } = await _seedCalibratedCampaign({
        out: outSetup,
      });
      await seedCacheWithTask(outSetup, setupCampaign.runId);
      const setupEvents: string[] = [];
      let releaseComposeDown!: () => void;
      const composeDownGate = new Promise<void>((r) => {
        releaseComposeDown = r;
      });
      await new Promise<void>((resolveDone, rejectDone) => {
        const p = executePairs({
          out: outSetup,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSetup,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          onSignalExit: (sig) => {
            setupEvents.push(`exit:${sig}`);
            resolveDone();
          },
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (inv.argv.includes("up")) {
                  setupEvents.push("compose-up-start");
                  return new Promise((_resolve, reject) => {
                    inv.signal?.addEventListener(
                      "abort",
                      () => {
                        setupEvents.push("compose-up-aborted");
                        reject(new Error("aborted during setup"));
                      },
                      { once: true },
                    );
                    queueMicrotask(() => {
                      process.emit("SIGINT", "SIGINT");
                      setTimeout(() => {
                        releaseComposeDown();
                      }, 20);
                    });
                  });
                }
                if (inv.argv.includes("down")) {
                  setupEvents.push("compose-down-start");
                  await composeDownGate;
                  const lockStillHeld = await lstat(lockSetup)
                    .then(() => {
                      return true;
                    })
                    .catch(() => {
                      return false;
                    });
                  setupEvents.push(`lock-during-down:${String(lockStillHeld)}`);
                  setupEvents.push("compose-down-end");
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
        });
        p.catch((err) => {
          if (setupEvents.length === 0) {
            rejectDone(err);
          }
        });
      });
      expect(setupEvents).toEqual([
        "compose-up-start",
        "compose-up-aborted",
        "compose-down-start",
        "lock-during-down:true",
        "compose-down-end",
        "exit:SIGINT",
      ]);
      await expect(lstat(lockSetup)).rejects.toThrow();

      // 2. Signal during OUTER EXECUTION and OUTER VERIFICATION via real runOuter:
      //    lock MUST remain held until native Harbor process finishes shutting down!
      const outOuter = join(sandbox, "campaign-i9-outer");
      const lockOuter = join(sandbox, "i9-outer.lock");
      const { campaign: outerCampaign } = await _seedCalibratedCampaign({
        out: outOuter,
      });
      await seedCacheWithTask(outOuter, outerCampaign.runId);
      const { runOuter } = await import("../outer/outer.ts");
      const { createConnection } = await import("node:net");
      const sendCtl = async (
        socketPath: string,
        payload: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        return new Promise((resolvePromise, reject) => {
          const sock = createConnection({
            path: socketPath,
            allowHalfOpen: true,
          });
          let buf = "";
          sock.once("error", reject);
          sock.once("connect", () => {
            sock.end(`${JSON.stringify(payload)}\n`, "utf8");
          });
          sock.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
          });
          sock.once("end", () => {
            resolvePromise(JSON.parse(buf) as Record<string, unknown>);
          });
        });
      };

      const verifyEvents: string[] = [];
      let innerCount = 0;
      await new Promise<void>((resolveDone) => {
        const p = executePairs({
          out: outOuter,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockOuter,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          onSignalExit: (sig) => {
            verifyEvents.push(`exit:${sig}`);
            resolveDone();
          },
          runInnerSlot: async (ctx) => {
            innerCount += 1;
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
          invokeRunOuter: (outerOpts) => {
            return runOuter({
              ...outerOpts,
              verifyWorkerAppWritable: async () => {},
              executeSlot: async () => {
                verifyEvents.push("outer-exec-done");
                return {
                  execution: {
                    exitCode: 0,
                    signal: null,
                    supervisorTimeout: false,
                    nativeTimeout: false,
                    terminalReason: "normal_stop",
                    turns: _obs(1),
                    requestedCalls: _obs(0),
                    callStarts: _obs(0),
                    callFailures: _obs(0),
                    errors: _obs(0),
                    guardEvents: _obs(0),
                    editEvents: _obs(0),
                    compactionEvents: _obs(0),
                    requests: _obs(1),
                    firstPromptTokens: _obs(100),
                    inputTokens: _obs(100),
                    cacheReadTokens: _obs(0),
                    cacheWriteTokens: _obs(0),
                    outputTokens: _obs(10),
                    interruptedRequests: _obs(0),
                    drainedRequests: _obs(0),
                    deliveredBytes: _obs(64),
                    counterSource: "relay_and_pi",
                    coverage: "complete",
                  },
                  elapsedMs: 1000,
                  terminationLatencyMs: 5,
                  warmState: "warm",
                  reloaded: false,
                  startedAtUtc: "2026-12-19T00:00:00.000Z",
                  stopConfirmed: true,
                  failureReasons: [],
                };
              },
              runProcess: async (inv) => {
                const sock = inv.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
                const token = inv.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
                const instrSha = inv.env.MAGPIE_OUTER_INSTRUCTION_SHA256 ?? "";
                await sendCtl(sock, {
                  op: "setup",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-i9-verify",
                });
                await sendCtl(sock, {
                  op: "run",
                  token,
                  arm: outerOpts.slot.arm,
                  model: outerOpts.slot.model,
                  containerId: "ctr-i9-verify",
                  instructionSha256: instrSha,
                  startNs: String(process.hrtime.bigint()),
                });
                // Now in Harbor VERIFICATION phase (worker already stopped, relay closed!).
                verifyEvents.push("harbor-verify-start");
                await new Promise<void>((resolveShutdown) => {
                  inv.signal?.addEventListener(
                    "abort",
                    () => {
                      verifyEvents.push("harbor-verify-aborted");
                      setTimeout(async () => {
                        const lockHeld = await lstat(lockOuter)
                          .then(() => {
                            return true;
                          })
                          .catch(() => {
                            return false;
                          });
                        verifyEvents.push(
                          `lock-during-harbor-shutdown:${String(lockHeld)}`,
                        );
                        verifyEvents.push("harbor-shutdown-done");
                        resolveShutdown();
                      }, 20);
                    },
                    { once: true },
                  );
                  queueMicrotask(() => {
                    process.emit("SIGTERM", "SIGTERM");
                  });
                });
                return {
                  exitCode: null,
                  signal: "SIGTERM",
                  stdout: "",
                  stderr: "",
                };
              },
            });
          },
        });
        p.catch(() => {});
      });
      expect(innerCount).toBe(2);
      expect(verifyEvents).toEqual([
        "outer-exec-done",
        "harbor-verify-start",
        "harbor-verify-aborted",
        "lock-during-harbor-shutdown:true",
        "harbor-shutdown-done",
        "exit:SIGTERM",
      ]);
      await expect(lstat(lockOuter)).rejects.toThrow();

      // 3. Signal during INNER EXECUTION (real provisionInnerContainer + real runInner):
      //    both native smevals child and Compose stack MUST shut down before lock release!
      const outExec = join(sandbox, "campaign-i9-exec");
      const lockExec = join(sandbox, "i9-exec.lock");
      const { campaign: execCampaign } = await _seedCalibratedCampaign({
        out: outExec,
      });
      await seedCacheWithTask(outExec, execCampaign.runId);
      const { runInner } = await import("../inner/inner.ts");
      const execEvents: string[] = [];
      await new Promise<void>((resolveDone, rejectDone) => {
        const p = executePairs({
          out: outExec,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockExec,
          verifyRepoBaseline: _verifyCachedBaseline,
          ollamaClient: _makeFakeOllama([]),
          onSignalExit: (sig) => {
            execEvents.push(`exit:${sig}`);
            resolveDone();
          },
          provisionInnerContainer: (opts) => {
            return provisionInnerContainer({
              ...opts,
              execCommand: async (inv) => {
                if (
                  inv.argv.includes("ps") &&
                  inv.argv.includes("supervisor")
                ) {
                  return { stdout: "sup-i9-exec\n", stderr: "" };
                }
                if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                  return { stdout: "task-i9-exec\n", stderr: "" };
                }
                if (inv.argv.includes("inspect")) {
                  return { stdout: "true\n", stderr: "" };
                }
                if (inv.argv.includes("down")) {
                  const lockHeld = await lstat(lockExec)
                    .then(() => {
                      return true;
                    })
                    .catch(() => {
                      return false;
                    });
                  execEvents.push(`compose-down-lock:${String(lockHeld)}`);
                }
                return { stdout: "", stderr: "" };
              },
            });
          },
          invokeRunInner: (innerOpts) => {
            return runInner({
              ...innerOpts,
              runProcess: async (inv) => {
                execEvents.push("smevals-start");
                await new Promise<void>((resolveChild) => {
                  inv.signal?.addEventListener(
                    "abort",
                    () => {
                      execEvents.push("smevals-aborted");
                      setTimeout(async () => {
                        const lockHeld = await lstat(lockExec)
                          .then(() => {
                            return true;
                          })
                          .catch(() => {
                            return false;
                          });
                        execEvents.push(
                          `smevals-exit-lock:${String(lockHeld)}`,
                        );
                        resolveChild();
                      }, 15);
                    },
                    { once: true },
                  );
                  queueMicrotask(() => {
                    process.emit("SIGINT", "SIGINT");
                  });
                });
                return { exitCode: null, stdout: "", stderr: "" };
              },
            });
          },
        });
        p.catch((err) => {
          if (execEvents.length === 0) {
            rejectDone(err);
          }
        });
      });
      expect(execEvents).toContain("smevals-start");
      expect(execEvents).toContain("smevals-aborted");
      expect(execEvents).toContain("smevals-exit-lock:true");
      expect(execEvents).toContain("compose-down-lock:true");
      expect(execEvents.at(-1)).toBe("exit:SIGINT");
      await expect(lstat(lockExec)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("maps innerContainer native subprocess failures to typed faults without leaking raw child stderr (I18)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-i18-")),
    );
    const binDir = join(sandbox, "bin");
    const workDir = join(sandbox, "work");
    const sentinel = "SENTINEL_INNER_COMPOSE_STDERR_SECRET_882";
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const fakeDocker = join(binDir, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\necho "${sentinel}" >&2\nexit 17\n`,
      { mode: 0o755 },
    );
    const { chmod } = await import("node:fs/promises");
    await chmod(fakeDocker, 0o755);
    const { campaign } = await _seedCalibratedCampaign({
      out: join(sandbox, "campaign"),
    });
    const firstInnerSlot = buildSchedule(campaign.contractId, {
      root: REPO_ROOT,
    })[0]!;
    try {
      let caughtError: unknown;
      try {
        await provisionInnerContainer({
          slot: firstInnerSlot,
          campaign,
          stagedCacheDir: join(sandbox, "staged"),
          repoRoot: REPO_ROOT,
          workRoot: workDir,
          upstream: new URL("http://127.0.0.1:11434"),
          dockerHost: "unix:///tmp/fake-i18.sock",
          dockerComposePluginPath: fakeDocker,
          toolPath: `${binDir}:/usr/bin:/bin`,
        });
      } catch (error: unknown) {
        caughtError = error;
      }
      expect(caughtError).toBeInstanceOf(Error);
      const message =
        caughtError instanceof Error
          ? caughtError.message
          : String(caughtError);
      expect(message).not.toContain(sentinel);
      expect(message).toMatch(/process_error|inner-compose/i);
      expect(message).toMatch(/retry/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
