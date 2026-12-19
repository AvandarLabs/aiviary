import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { EVAL_HOME_DIR, EVAL_PATH } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import {
  computeCalibrationId,
  resolveCalibrationStepConfigId,
} from "../calibration/calibration.ts";
import type { CalibrationManifest } from "../calibration/calibration.ts";
import {
  computeCampaignCleanInputHashes,
  computeCampaignSourceHashes,
  recoverCampaign,
  resolveSiblingRuntimeDir,
} from "../campaign/recovery.ts";
import { readEvidence, saveEvidence } from "../evidence/evidence.ts";
import type {
  ArgvToken,
  Attempt,
  Campaign,
  ObservedCount,
  Resource,
} from "../evidence/schemas.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { formatL1RecoveryRecordLocation } from "../stage/stage.ts";
import { resolveDockerMountTempRoot } from "../supervisor/docker.ts";
import { buildEvalHelp, parseEvalArgs, parseEvalEnv, runEval } from "./cli.ts";
import {
  cloneVerifiedUvCacheToScratch,
  preparePrivateSiblingStagedCache,
  verifyPrivateSiblingStagedCache,
} from "./stagedCache.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DIG_A = `sha256:${"a".repeat(64)}`;
const DIG_B = `sha256:${"b".repeat(64)}`;
const HEX_C = "c".repeat(64);

type RepoPins = {
  bareId: string;
  legacyId: string;
  commonId: string;
  scheduleId: string;
  manifest: CalibrationManifest;
  cleanInputHashes: Campaign["cleanInputHashes"];
  sourceHashes: NonNullable<Campaign["sourceHashes"]>;
};

let cachedPins: RepoPins | undefined;

/** Loads pinned repo IDs and live hashes once per test file. */
async function _getPins(): Promise<RepoPins> {
  if (cachedPins !== undefined) {
    return cachedPins;
  }
  const [calRaw, cleanInputHashes, sourceHashes] = await Promise.all([
    readFile(join(REPO_ROOT, "evals", "magpie", "calibration.v1.json"), "utf8"),
    computeCampaignCleanInputHashes(REPO_ROOT),
    computeCampaignSourceHashes(REPO_ROOT),
  ]);
  const manifest = JSON.parse(calRaw) as CalibrationManifest;
  cachedPins = {
    bareId: manifest.bareId,
    legacyId: manifest.legacyId,
    commonId: manifest.commonId,
    scheduleId: loadScheduleManifest(REPO_ROOT).scheduleId,
    manifest,
    cleanInputHashes,
    sourceHashes,
  };
  return cachedPins;
}

/** Fast cached baseline verifier reusing loaded repo pins. */
async function _verifyCachedBaseline(): Promise<{ commonId: string }> {
  const pins = await _getPins();
  return { commonId: pins.commonId };
}

/** Builds an observed non-negative integer count. */
function _obs(value: number): ObservedCount {
  return { status: "observed", value };
}

/** Builds a valid `Campaign` fixture with configurable gates. */
function _makeCampaign(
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
        ? computeCalibrationId(_makeResources(pins))
        : { status: "pending" },
    gates,
    logicalRoots: {
      inputs: "$INPUTS",
      scratch: "$SCRATCH",
      campaign: "$CAMPAIGN",
    },
  };
}

/** Builds canonical 8-step calibrated `Resource[]` matching `pins.manifest`. */
function _makeResources(pins: Readonly<RepoPins>): Resource[] {
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  const { manifest } = pins;
  const baseEnv: Resource["controlledEnv"] = {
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
  return manifest.steps.map((stepSpec, idx) => {
    const controlledEnv: Resource["controlledEnv"] =
      stepSpec.label === "bare"
        ? baseEnv
        : {
            ...baseEnv,
            AIVIARY_BIRD_VERSION: manifest.legacyVersion,
            AIVIARY_BRAND_SHA256: manifest.brandEnvSha256,
          };
    const addendumBytes = stepSpec.label === "addendum" ? 400 : 0;
    const totalBytes = 4984 + addendumBytes;
    const prevTotalBytes = idx === 0 ? totalBytes : 4984;
    const tokens = 900 + idx * 10;
    const prevTokens = idx === 0 ? tokens : 900 + (idx - 1) * 10;
    return {
      schemaVersion: 1,
      arm: stepSpec.arm,
      configId: resolveCalibrationStepConfigId(stepSpec, manifest),
      wrapperArgv: stepSpec.wrapperArgv as ArgvToken[],
      childArgv: stepSpec.childArgv as ArgvToken[],
      controlledEnv,
      orderedResources:
        stepSpec.orderedResources as Resource["orderedResources"],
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
      initialServerTokens: _obs(tokens),
      calibrationStep: stepSpec.step,
      calibrationLabel: stepSpec.label,
      signedCalibrationDeltas: {
        bytes: _obs(idx === 0 ? 0 : totalBytes - prevTotalBytes),
        serverTokens: _obs(idx === 0 ? 0 : tokens - prevTokens),
      },
    };
  });
}

/** Builds a valid zero-win (measured loss) `Attempt` for one scheduled slot. */
function _makeZeroWinAttempt(options: {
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
    terminationLatencyMs: _obs(5),
    taskBytes: 240,
    firstRequestFingerprints: {
      systemPromptSha256: pins.commonId,
      systemPromptBytes: 2148,
      toolsSha256: HEX_C,
      toolsBytes: 2836,
    },
    pairedOverheadInputs: {
      calibrationStepBytes: _obs(4984),
      firstPromptTokens: _obs(940),
      taskBytes: 240,
    },
    execution: {
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      terminalReason: "normal_stop",
      turns: _obs(2),
      requestedCalls: _obs(2),
      callStarts: _obs(2),
      callFailures: _obs(0),
      errors: _obs(0),
      guardEvents: _obs(0),
      editEvents: _obs(1),
      compactionEvents: _obs(0),
      requests: _obs(2),
      firstPromptTokens: _obs(940),
      inputTokens: _obs(1880),
      cacheReadTokens: _obs(400),
      cacheWriteTokens: _obs(0),
      outputTokens: _obs(160),
      interruptedRequests: _obs(0),
      drainedRequests: _obs(0),
      deliveredBytes: _obs(400),
      counterSource: "relay_and_pi",
      coverage: "complete",
    },
    grade: {
      nativeRunId:
        slot.tier === "inner" ? "smevals-run-0001" : "harbor-job-0001",
      nativeGradeOrTrialId:
        slot.tier === "inner" ? "grade-def-0001" : "trial-out-0001",
      collected: _obs(4),
      passed: _obs(0),
      failed: _obs(4),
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

/** Captures stdout and stderr streams for deterministic CLI tests. */
function _captureStreams(): {
  stdout: string[];
  stderr: string[];
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    writeStdout: (text) => {
      stdout.push(text);
    },
    writeStderr: (text) => {
      stderr.push(text);
    },
  };
}

describe("magpie-eval CLI commands and offline replay", () => {
  beforeAll(async () => {
    await _getPins();
  }, 30_000);

  it("replays without inference or native grading", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-replay-")),
    );
    const inputs = join(sandbox, "private-inputs");
    const out = join(sandbox, "campaign-archive");
    await mkdir(join(inputs, "tasks", "constraints-scheduling"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(inputs, "tasks", "constraints-scheduling", "instruction.md"),
      "Schedule meeting.\n",
      { mode: 0o600 },
    );

    let modelCalls = 0;
    let graderCalls = 0;
    const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });

    const deps = {
      repoRoot: REPO_ROOT,
      isInteractive: false,
      verifyRepoBaseline: _verifyCachedBaseline,
      stageInputs: async (opts: Readonly<{ inputs: string; out: string }>) => {
        const campaign = _makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        });
        await saveEvidence({
          out: opts.out,
          inputs: opts.inputs,
          kind: "campaign",
          value: campaign,
        });
        return campaign;
      },
      calibrate: async (targetOut: string) => {
        modelCalls += 9;
        const resources = _makeResources(pins);
        const existing = await readEvidence(targetOut);
        await saveEvidence({
          out: targetOut,
          kind: "resources",
          value: resources,
        });
        await saveEvidence({
          out: targetOut,
          kind: "campaign",
          value: {
            ...existing.campaign,
            calibrationId: computeCalibrationId(resources),
            activeContext: 131072,
            gates: { ...existing.campaign.gates, L2: "passed" },
          },
        });
        return resources;
      },
      executePairs: async (
        opts: Readonly<{ out: string; phase: "smoke" | "run" }>,
      ): Promise<Summary> => {
        const loaded = await readEvidence(opts.out);
        const existingKeys = new Set(
          loaded.attempts.map((row) => {
            return `${row.slot.pairId}:${row.slot.arm}`;
          }),
        );
        const targetSlots =
          opts.phase === "smoke" ? allSlots.slice(0, 4) : allSlots;
        const added: Attempt[] = [];
        await targetSlots.reduce(async (previous, slot) => {
          await previous;
          const key = `${slot.pairId}:${slot.arm}`;
          if (existingKeys.has(key)) {
            return;
          }
          modelCalls += 1;
          graderCalls += 1;
          const row = _makeZeroWinAttempt({
            runId: loaded.campaign.runId,
            slot,
            pins,
          });
          await saveEvidence({ out: opts.out, kind: "attempt", value: row });
          added.push(row);
        }, Promise.resolve());
        const combined = [...loaded.attempts, ...added];
        const summary = buildReport({
          campaign: loaded.campaign,
          resources: loaded.resources,
          attempts: combined,
          root: REPO_ROOT,
        });
        await saveEvidence({ out: opts.out, kind: "summary", value: summary });
        const nextGates =
          opts.phase === "smoke"
            ? { ...loaded.campaign.gates, L3: "passed" as const }
            : { ...loaded.campaign.gates, L4: "passed" as const };
        await saveEvidence({
          out: opts.out,
          kind: "campaign",
          value: { ...loaded.campaign, gates: nextGates },
        });
        return summary;
      },
    };

    try {
      // 1. Stage -> Calibrate -> Smoke -> Run (complete zero-win campaign).
      const stageOut = _captureStreams();
      expect(
        await runEval(
          parseEvalArgs([
            "stage",
            "--inputs",
            inputs,
            "--out",
            out,
            "--verbose",
          ]),
          { ...deps, ...stageOut },
        ),
      ).toBe(0);
      expect(JSON.parse(stageOut.stdout.join("")).gates.L1).toBe("passed");

      // Private sibling staged cache exists, and ZERO host input path is stored anywhere!
      const runtimeDir = resolveSiblingRuntimeDir(out);
      const cacheManifestRaw = await readFile(
        join(runtimeDir, "staged", "cache-manifest.json"),
        "utf8",
      );
      expect(cacheManifestRaw).not.toContain(inputs);
      expect(cacheManifestRaw).toContain(
        "tasks/constraints-scheduling/instruction.md",
      );
      const campaignRaw = await readFile(join(out, "campaign.json"), "utf8");
      expect(campaignRaw).not.toContain(inputs);

      const calOut = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          ...deps,
          lockPath: join(sandbox, "cli-flow.lock"),
          ...calOut,
        }),
      ).toBe(0);

      const smokeOut = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["smoke", "--out", out]), {
          ...deps,
          ...smokeOut,
        }),
      ).toBe(0);

      // I6: Repeating stage on an occupied campaign after smoke MUST fail closed
      // BEFORE any mutation, preserving all evidence, runId, and sibling cache!
      const beforeCampaignBytes = await readFile(join(out, "campaign.json"));
      const beforeResourcesBytes = await readFile(join(out, "resources.json"));
      const beforeAttemptsBytes = await readFile(join(out, "attempts.jsonl"));
      const beforeSummaryBytes = await readFile(join(out, "summary.json"));
      const beforeCacheBytes = await readFile(
        join(runtimeDir, "staged", "cache-manifest.json"),
      );
      let repeatStageCalled = 0;
      const repeatStageOut = _captureStreams();
      expect(
        await runEval(
          parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
          {
            ...deps,
            stageInputs: async () => {
              repeatStageCalled += 1;
              throw new Error("stageInputs must not run on occupied out");
            },
            ...repeatStageOut,
          },
        ),
      ).toBe(1);
      expect(repeatStageCalled).toBe(0);
      expect(repeatStageOut.stdout.join("")).toBe("");
      expect(repeatStageOut.stderr.join("")).toMatch(/occupied|existing/i);
      expect(await readFile(join(out, "campaign.json"))).toEqual(
        beforeCampaignBytes,
      );
      expect(await readFile(join(out, "resources.json"))).toEqual(
        beforeResourcesBytes,
      );
      expect(await readFile(join(out, "attempts.jsonl"))).toEqual(
        beforeAttemptsBytes,
      );
      expect(await readFile(join(out, "summary.json"))).toEqual(
        beforeSummaryBytes,
      );
      expect(
        await readFile(join(runtimeDir, "staged", "cache-manifest.json")),
      ).toEqual(beforeCacheBytes);

      const runOut = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["run", "--out", out]), {
          ...deps,
          ...runOut,
        }),
      ).toBe(0);
      const runSummary = JSON.parse(runOut.stdout.join("")) as Summary;
      expect(runSummary.complete).toBe(true);
      expect(runSummary.tiers.inner.armA.timedPasses).toBe(0);
      expect(runSummary.tiers.inner.armB.timedPasses).toBe(0);

      // 2. Remove sibling cache completely and reset counters before offline report replay.
      await rm(runtimeDir, { recursive: true, force: true });
      modelCalls = 0;
      graderCalls = 0;

      const rep1 = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          ...deps,
          ...rep1,
        }),
      ).toBe(0);
      const firstSummary = JSON.parse(rep1.stdout.join("")) as Summary;

      const rep2 = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          ...deps,
          ...rep2,
        }),
      ).toBe(0);
      const secondSummary = JSON.parse(rep2.stdout.join("")) as Summary;

      expect(secondSummary).toEqual(firstSummary);
      expect(rep2.stdout.join("")).toBe(rep1.stdout.join(""));
      expect([modelCalls, graderCalls]).toEqual([0, 0]);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("passed");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("blocks failed gates, rejects source/summary drift, and returns nonzero on partial report", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-gates-")),
    );
    const out = join(sandbox, "campaign");
    try {
      // L1 pending -> calibrate blocked.
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "pending",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      const calFail = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...calFail,
        }),
      ).toBe(1);
      expect(calFail.stdout.join("")).toBe("");
      expect(calFail.stderr.join("")).toContain("L1");

      // L1 passed, L2 pending -> smoke blocked.
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      const smokeFail = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["smoke", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...smokeFail,
        }),
      ).toBe(1);
      expect(smokeFail.stderr.join("")).toContain("L2");

      // L1+L2 passed, L3 pending -> run blocked; partial report exits 1.
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: _makeResources(pins),
      });
      const runFail = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["run", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...runFail,
        }),
      ).toBe(1);
      expect(runFail.stderr.join("")).toContain("L3");

      const partialRep = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...partialRep,
        }),
      ).toBe(1);
      expect(JSON.parse(partialRep.stdout.join("")).complete).toBe(false);

      // Drift in persisted sourceHashes rejects without silently resealing.
      const drifted = _makeCampaign(pins, {
        L1: "passed",
        L2: "passed",
        L3: "pending",
        L4: "pending",
        L5: "pending",
      });
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...drifted,
          sourceHashes: { ...pins.sourceHashes, adapter: "f".repeat(64) },
        },
      });
      const driftRep = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...driftRep,
        }),
      ).toBe(1);
      expect(driftRep.stderr.join("")).toMatch(/drift|pin/i);

      // Tampered retained summary.json fails byte-for-byte replay comparison.
      await saveEvidence({ out, kind: "campaign", value: drifted });
      const tamperedSummary = JSON.parse(partialRep.stdout.join("")) as Summary;
      await saveEvidence({
        out,
        kind: "summary",
        value: { ...tamperedSummary, summarySha256: "e".repeat(64) },
      });
      const sumDriftRep = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...sumDriftRep,
        }),
      ).toBe(1);
      expect(sumDriftRep.stderr.join("")).toMatch(/drift|differ/i);

      // C4: calibrate MUST exit nonzero when gates.L2 remains pending (never exit 0 with L2 pending).
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      const calStillPending = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-gates.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          calibrate: async () => {
            // Simulate calibrate returning resources without setting gates.L2 = "passed".
            return _makeResources(pins);
          },
          ...calStillPending,
        }),
      ).toBe(1);
      expect(calStillPending.stderr.join("")).toMatch(/L2/i);

      // C4: calibrate forwards runL2Controls output as l2Controls into calibrate(...) and exits 0 only when L2 passes.
      let receivedL2Controls: unknown;
      const calWithControls = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-gates.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          runL2Controls: async () => {
            return {
              modelDigest: DIG_B,
              activeContext: 131072,
              localRoutesOnly: true,
              bareEditToolCall: { editEvents: 1, callStarts: 1 },
              legacyEditToolCall: { editEvents: 1, callStarts: 2 },
              legacyRecallVerified: true,
              legacySessionOnDisk: true,
            };
          },
          calibrate: async (targetOut, opts) => {
            receivedL2Controls = opts?.l2Controls;
            const resources = _makeResources(pins);
            const existing = await readEvidence(targetOut);
            await saveEvidence({
              out: targetOut,
              kind: "resources",
              value: resources,
            });
            await saveEvidence({
              out: targetOut,
              kind: "campaign",
              value: {
                ...existing.campaign,
                calibrationId: computeCalibrationId(resources),
                activeContext: 131072,
                gates: { ...existing.campaign.gates, L2: "passed" },
              },
            });
            return resources;
          },
          ...calWithControls,
        }),
      ).toBe(0);
      expect(receivedL2Controls).toBeDefined();
      expect(
        (receivedL2Controls as { activeContext?: number }).activeContext,
      ).toBe(131072);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles TTY menu, TTY prompts, TTY cancellation, and noninteractive omissions", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-tty-")),
    );
    const out = join(sandbox, "campaign");
    try {
      // Non-interactive absent command -> exit 2 with exact answering invocation on stderr.
      const noCmd = _captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noCmd,
        }),
      ).toBe(2);
      expect(noCmd.stdout.join("")).toBe("");
      expect(noCmd.stderr.join("")).toContain("pnpm magpie-eval");

      // Non-interactive missing --out and missing --inputs print usage + exact command on stderr.
      const noOut = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report"]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noOut,
        }),
      ).toBe(2);
      expect(noOut.stdout.join("")).toBe("");
      expect(noOut.stderr.join("")).toContain("Usage:");
      expect(noOut.stderr.join("")).toContain("--out");

      const noInputs = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["stage", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noInputs,
        }),
      ).toBe(2);
      expect(noInputs.stdout.join("")).toBe("");
      expect(noInputs.stderr.join("")).toContain("Usage:");
      expect(noInputs.stderr.join("")).toContain("--inputs");

      // TTY menu cancelled -> nonzero, zero stdout.
      const cancelled = _captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: true,
          selectOption: async () => {
            return undefined;
          },
          ...cancelled,
        }),
      ).toBe(1);
      expect(cancelled.stdout.join("")).toBe("");
      expect(cancelled.stderr.join("")).toMatch(/cancel/i);

      // TTY selects `report` and answers `--out` via askIfMissing.
      const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "passed",
          L4: "passed",
          L5: "pending",
        }),
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: _makeResources(pins),
      });
      await allSlots.reduce(async (prev, slot) => {
        await prev;
        await saveEvidence({
          out,
          kind: "attempt",
          value: _makeZeroWinAttempt({ runId: "run-cli2026a", slot, pins }),
        });
      }, Promise.resolve());

      const interactiveOk = _captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: true,
          verifyRepoBaseline: _verifyCachedBaseline,
          selectOption: async () => {
            return 4; // report
          },
          askIfMissing: async () => {
            return out;
          },
          ...interactiveOk,
        }),
      ).toBe(0);
      expect(JSON.parse(interactiveOk.stdout.join("")).complete).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects unsafe paths, unknown flags, non-stage --inputs, and model overrides, and serves help", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-args-")),
    );
    const linkOut = join(sandbox, "symlink-out");
    await symlink(join(sandbox, "target"), linkOut);
    try {
      expect(() => {
        return parseEvalArgs(["run", "--unknown-flag"]);
      }).toThrow();
      expect(() => {
        return parseEvalArgs(["run", "--model", "gpt-4o", "--out", sandbox]);
      }).toThrow(/model|locked/i);
      expect(() => {
        return parseEvalArgs(["run", "--model=gpt-4o", "--out", sandbox]);
      }).toThrow(/model|locked/i);
      expect(() => {
        return parseEvalArgs(["run", "--inputs", sandbox, "--out", sandbox]);
      }).toThrow(/--inputs/);
      expect(() => {
        return parseEvalArgs(["bogus", "--out", sandbox]);
      }).toThrow(/unknown command/i);

      // Rejects paths inside Git repo, symlinks, and overlapping inputs/out.
      const insideRepo = _captureStreams();
      expect(
        await runEval(
          parseEvalArgs([
            "report",
            "--out",
            join(REPO_ROOT, ".tmp-cli-denied"),
          ]),
          { repoRoot: REPO_ROOT, isInteractive: false, ...insideRepo },
        ),
      ).toBe(1);
      expect(insideRepo.stdout.join("")).toBe("");

      const symOut = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", linkOut]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...symOut,
        }),
      ).toBe(1);

      const overlapDir = join(sandbox, "overlap");
      await mkdir(overlapDir, { mode: 0o700 });
      const overlap = _captureStreams();
      expect(
        await runEval(
          parseEvalArgs([
            "stage",
            "--inputs",
            overlapDir,
            "--out",
            join(overlapDir, "sub"),
          ]),
          { repoRoot: REPO_ROOT, isInteractive: false, ...overlap },
        ),
      ).toBe(1);
      expect(overlap.stderr.join("")).toMatch(/overlap/i);

      // Help on stdout, exit 0.
      const helpRun = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["--help"]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...helpRun,
        }),
      ).toBe(0);
      expect(helpRun.stdout.join("")).toBe(buildEvalHelp());
      expect(helpRun.stderr.join("")).toBe("");

      // Root main.ts entrypoint executes cleanly via Node.
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
        "--help",
      ]);
      expect(stdout).toContain("pnpm magpie-eval");
      expect(stderr).toBe("");
      expect(
        (
          await lstat(join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"))
        ).isFile(),
      ).toBe(true);

      // I3: parseEvalEnv validates allowed env vars with Zod and rejects disallowed overrides.
      const parsedEnv = parseEvalEnv({
        DOCKER_HOST: "unix:///var/run/docker.sock",
        UV_PYTHON_INSTALL_DIR: "/opt/uv/python",
        MAGPIE_OLLAMA_UPSTREAM: "http://127.0.0.1:11434",
        NO_COLOR: "1",
        PATH: "/usr/bin:/bin",
      });
      expect(parsedEnv.dockerHost).toBe("unix:///var/run/docker.sock");
      expect(parsedEnv.uvPythonInstallDir).toBe("/opt/uv/python");
      expect(parsedEnv.ollamaUpstream.origin).toBe("http://127.0.0.1:11434");
      expect(parsedEnv.noColor).toBe(true);
      expect(() => {
        return parseEvalEnv({ MAGPIE_TASKS: "all" });
      }).toThrow(/disallowed/i);
      expect(() => {
        return parseEvalEnv({ MAGPIE_TIER: "inner" });
      }).toThrow(/disallowed/i);
      expect(() => {
        return parseEvalEnv({ MAGPIE_SKIP_GATES: "1" });
      }).toThrow(/disallowed/i);
      expect(() => {
        return parseEvalEnv({ DOCKER_HOST: "ftp://invalid" });
      }).toThrow();
      expect(() => {
        return parseEvalEnv({ UV_PYTHON_INSTALL_DIR: "../relative" });
      }).toThrow();
      expect(() => {
        return parseEvalEnv({
          MAGPIE_OLLAMA_UPSTREAM: "https://api.example.com",
        });
      }).toThrow();

      // I3: main.ts rejects disallowed override env vars via Zod validation (exit 2).
      await expect(
        execFileAsync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
            "report",
            "--out",
            join(sandbox, "env-out"),
          ],
          { env: { ...process.env, MAGPIE_MODEL: "gpt-4o" } },
        ),
      ).rejects.toMatchObject({ code: 2 });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("extracts verified runtime/workspace.tar.gz and uv-tools tars with container-readable perms and rolls back L1 on cache failure", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-c3cache-")),
    );
    const inputs = join(sandbox, "prepare-inputs");
    const out = join(sandbox, "campaign-c3");
    const tmpPack = join(sandbox, "pack-src");
    try {
      // Reproduce real prepare.sh layout: runtime/workspace with pnpm symlink + workspace.tar.gz + uv-tools tars.
      await mkdir(join(inputs, "runtime", "bin"), {
        recursive: true,
        mode: 0o755,
      });
      await mkdir(join(inputs, "runtime", "workspace", "node_modules"), {
        recursive: true,
        mode: 0o755,
      });
      await mkdir(join(inputs, "uv-tools"), { recursive: true, mode: 0o700 });
      await mkdir(join(inputs, "verifier", "apt"), {
        recursive: true,
        mode: 0o700,
      });
      await mkdir(join(inputs, "tasks", "constraints-scheduling"), {
        recursive: true,
        mode: 0o700,
      });

      // Plant a real pnpm-style symlink inside $inputs/runtime/workspace (must NOT crash stage!).
      await writeFile(
        join(inputs, "runtime", "workspace", "package.json"),
        '{"name":"aiviary"}\n',
        { mode: 0o644 },
      );
      await symlink(
        "../package.json",
        join(inputs, "runtime", "workspace", "node_modules", "pkg-link"),
      );
      await writeFile(
        join(inputs, "runtime", "bin", "node"),
        "#!/bin/sh\necho node\n",
        { mode: 0o755 },
      );
      await writeFile(
        join(inputs, "verifier", "apt", "Packages"),
        "Package: curl\n",
        { mode: 0o644 },
      );
      await writeFile(
        join(inputs, "tasks", "constraints-scheduling", "instruction.md"),
        "Solve task.\n",
        { mode: 0o644 },
      );

      // Build verified runtime/workspace.tar.gz, uv-tools/smevals-0.2.0.tar, uv-tools/harbor-0.30.0.tar.
      await mkdir(join(tmpPack, "ws", "scripts"), { recursive: true });
      await writeFile(
        join(tmpPack, "ws", "scripts", "entry.ts"),
        "export const ok = true;\n",
        { mode: 0o600 },
      );
      await execFileAsync("tar", [
        "-czf",
        join(inputs, "runtime", "workspace.tar.gz"),
        "-C",
        join(tmpPack, "ws"),
        ".",
      ]);
      await mkdir(join(tmpPack, "smevals"), { recursive: true });
      await writeFile(
        join(tmpPack, "smevals", "smevals-marker.txt"),
        "smevals-0.2.0\n",
      );
      await execFileAsync("tar", [
        "-cf",
        join(inputs, "uv-tools", "smevals-0.2.0.tar"),
        "-C",
        join(tmpPack, "smevals"),
        ".",
      ]);
      await mkdir(join(tmpPack, "harbor"), { recursive: true });
      await writeFile(
        join(tmpPack, "harbor", "harbor-marker.txt"),
        "harbor-0.30.0\n",
      );
      await execFileAsync("tar", [
        "-cf",
        join(inputs, "uv-tools", "harbor-0.30.0.tar"),
        "-C",
        join(tmpPack, "harbor"),
        ".",
      ]);

      const expectedArchiveSha256 = {
        "runtime/workspace.tar.gz": sha256Hex(
          await readFile(join(inputs, "runtime", "workspace.tar.gz")),
        ),
        "uv-tools/smevals-0.2.0.tar": sha256Hex(
          await readFile(join(inputs, "uv-tools", "smevals-0.2.0.tar")),
        ),
        "uv-tools/harbor-0.30.0.tar": sha256Hex(
          await readFile(join(inputs, "uv-tools", "harbor-0.30.0.tar")),
        ),
      };

      const stageStream = _captureStreams();
      const code = await runEval(
        parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          stageInputs: async (opts) => {
            const campaign = _makeCampaign(pins, {
              L1: "passed",
              L2: "pending",
              L3: "pending",
              L4: "pending",
              L5: "pending",
            });
            await opts.beforePersistCampaign?.(campaign, {
              expectedArchiveSha256,
            });
            await saveEvidence({
              out: opts.out,
              inputs: opts.inputs,
              kind: "campaign",
              value: campaign,
            });
            return campaign;
          },
          ...stageStream,
        },
      );
      expect(code).toBe(0);

      const runtimeDir = resolveSiblingRuntimeDir(out);
      const stagedDir = join(runtimeDir, "staged");
      // Runtime extracted from workspace.tar.gz with container-readable 0o755 / a+rX perms!
      expect(
        await readFile(
          join(stagedDir, "runtime", "workspace", "scripts", "entry.ts"),
          "utf8",
        ),
      ).toContain("ok = true");
      expect((await lstat(join(stagedDir, "runtime"))).mode & 0o777).toBe(
        0o755,
      );
      expect(
        (await lstat(join(stagedDir, "runtime", "workspace"))).mode & 0o777,
      ).toBe(0o755);
      expect(
        (
          await lstat(
            join(stagedDir, "runtime", "workspace", "scripts", "entry.ts"),
          )
        ).mode & 0o444,
      ).toBe(0o444);
      expect(
        (await lstat(join(stagedDir, "runtime", "bin", "node"))).mode & 0o777,
      ).toBe(0o755);

      // uv-tools tarballs extracted into smevals-cache and harbor-cache matching campaign.ts!
      expect(
        await readFile(
          join(stagedDir, "uv-tools", "smevals-cache", "smevals-marker.txt"),
          "utf8",
        ),
      ).toContain("smevals-0.2.0");
      expect(
        await readFile(
          join(stagedDir, "uv-tools", "harbor-cache", "harbor-marker.txt"),
          "utf8",
        ),
      ).toContain("harbor-0.30.0");

      // Private evidence and runtime root stay 0o700 / 0o600.
      expect((await lstat(runtimeDir)).mode & 0o777).toBe(0o700);
      expect(
        (await lstat(join(stagedDir, "cache-manifest.json"))).mode & 0o777,
      ).toBe(0o600);
      expect((await lstat(out)).mode & 0o777).toBe(0o700);

      // Cache failure (symlink inside $inputs/tasks) MUST NOT leave gates.L1 = "passed" persisted!
      const badInputs = join(sandbox, "bad-inputs");
      const badOut = join(sandbox, "bad-campaign");
      await mkdir(join(badInputs, "tasks", "constraints-scheduling"), {
        recursive: true,
        mode: 0o700,
      });
      await symlink(
        "/etc/hosts",
        join(badInputs, "tasks", "constraints-scheduling", "evil-link"),
      );
      const badStageStream = _captureStreams();
      const badCode = await runEval(
        parseEvalArgs(["stage", "--inputs", badInputs, "--out", badOut]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          stageInputs: async (opts) => {
            const campaign = _makeCampaign(pins, {
              L1: "passed",
              L2: "pending",
              L3: "pending",
              L4: "pending",
              L5: "pending",
            });
            // Even if a mock ignores beforePersistCampaign and writes L1=passed, rollback must fire!
            await saveEvidence({
              out: opts.out,
              inputs: opts.inputs,
              kind: "campaign",
              value: campaign,
            });
            return campaign;
          },
          ...badStageStream,
        },
      );
      expect(badCode).toBe(1);
      const afterBad = await readEvidence(badOut);
      expect(afterBad.campaign.gates.L1).not.toBe("passed");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("verifies archive SHA-256 and tar traversal/symlink safety, masks perms, and validates cache-manifest.json", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-staged-cache-sec-")),
    );
    const makeEvilTar = async (
      outTar: string,
      kind: "abs" | "dotdot" | "symlink-escape" | "world-write",
    ): Promise<string> => {
      const script = [
        "import io, sys, tarfile",
        "out_path, kind = sys.argv[1], sys.argv[2]",
        "with tarfile.open(out_path, 'w:gz') as tf:",
        "  if kind == 'abs':",
        "    info = tarfile.TarInfo('/tmp/magpie-evil.txt')",
        "    data = b'nope'",
        "    info.size = len(data)",
        "    tf.addfile(info, io.BytesIO(data))",
        "  elif kind == 'dotdot':",
        "    info = tarfile.TarInfo('../escape.txt')",
        "    data = b'nope'",
        "    info.size = len(data)",
        "    tf.addfile(info, io.BytesIO(data))",
        "  elif kind == 'symlink-escape':",
        "    info = tarfile.TarInfo('scripts/escape-link')",
        "    info.type = tarfile.SYMTYPE",
        "    info.linkname = '../../outside'",
        "    tf.addfile(info)",
        "  else:",
        "    d = tarfile.TarInfo('scripts')",
        "    d.type = tarfile.DIRTYPE",
        "    d.mode = 0o777",
        "    tf.addfile(d)",
        "    f = tarfile.TarInfo('scripts/plain.txt')",
        "    data = b'hello\\n'",
        "    f.size = len(data)",
        "    f.mode = 0o666",
        "    tf.addfile(f, io.BytesIO(data))",
        "    x = tarfile.TarInfo('scripts/run.sh')",
        "    xdata = b'#!/bin/sh\\n'",
        "    x.size = len(xdata)",
        "    x.mode = 0o777",
        "    tf.addfile(x, io.BytesIO(xdata))",
        "    lnk = tarfile.TarInfo('scripts/safe-link')",
        "    lnk.type = tarfile.SYMTYPE",
        "    lnk.linkname = 'plain.txt'",
        "    tf.addfile(lnk)",
      ].join("\n");
      await execFileAsync("python3", ["-c", script, outTar, kind]);
      return sha256Hex(await readFile(outTar));
    };

    try {
      const inputs = join(sandbox, "inputs");
      const out = join(sandbox, "campaign");
      await mkdir(join(inputs, "runtime"), { recursive: true, mode: 0o700 });
      await mkdir(join(inputs, "tasks", "constraints-scheduling"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        join(inputs, "tasks", "constraints-scheduling", "instruction.md"),
        "Task.\n",
        { mode: 0o600 },
      );

      // 1. Safe tarball with world-writable bits + valid internal relative symlink.
      const goodTar = join(inputs, "runtime", "workspace.tar.gz");
      const goodSha = await makeEvilTar(goodTar, "world-write");

      // Missing expectedArchiveSha256 MUST fail closed before extraction.
      await expect(
        preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-cachesec1",
        }),
      ).rejects.toThrow(/digest|sha256|archive/i);

      // Wrong expectedArchiveSha256 MUST fail closed before extraction.
      await expect(
        preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-cachesec1",
          expectedArchiveSha256: {
            "runtime/workspace.tar.gz": "0".repeat(64),
          },
        }),
      ).rejects.toThrow(/digest|sha256|mismatch/i);

      // Matching digest succeeds and strips group/other write bits (M6).
      await preparePrivateSiblingStagedCache({
        canonicalInputs: inputs,
        canonicalOut: out,
        runId: "run-cachesec1",
        expectedArchiveSha256: {
          "runtime/workspace.tar.gz": goodSha,
        },
      });
      const stagedDir = join(resolveSiblingRuntimeDir(out), "staged");
      expect(
        (await lstat(join(stagedDir, "runtime", "workspace", "scripts"))).mode &
          0o777,
      ).toBe(0o755);
      expect(
        (
          await lstat(
            join(stagedDir, "runtime", "workspace", "scripts", "plain.txt"),
          )
        ).mode & 0o777,
      ).toBe(0o644);
      expect(
        (
          await lstat(
            join(stagedDir, "runtime", "workspace", "scripts", "run.sh"),
          )
        ).mode & 0o777,
      ).toBe(0o755);

      // verifyPrivateSiblingStagedCache passes on intact cache.
      const verified = await verifyPrivateSiblingStagedCache({
        stagedCacheDir: stagedDir,
        expectedRunId: "run-cachesec1",
        canonicalOut: out,
      });
      expect(verified.runId).toBe("run-cachesec1");

      // Wrong runId rejects.
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-other99",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/runId/i);

      // Tampered file bytes reject.
      const taskInstr = join(
        stagedDir,
        "tasks",
        "constraints-scheduling",
        "instruction.md",
      );
      await chmod(taskInstr, 0o644);
      await writeFile(taskInstr, "TAMPERED!\n", { mode: 0o644 });
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-cachesec1",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/sha256|hash|mismatch|size|bytes/i);

      // Tampered cache-manifest.json with secret key rejects without leaking secret.
      const manifestPath = join(stagedDir, "cache-manifest.json");
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          runId: "run-cachesec1",
          entries: {},
          SECRET_CACHE_KEY: "SECRET_CACHE_VAL",
        }),
        { mode: 0o600 },
      );
      let manifestErr = "";
      try {
        await verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-cachesec1",
          canonicalOut: out,
        });
      } catch (error: unknown) {
        manifestErr = error instanceof Error ? error.message : String(error);
      }
      expect(manifestErr).toMatch(/cache-manifest\.json|unknown_key/i);
      expect(manifestErr).not.toContain("SECRET_CACHE_KEY");
      expect(manifestErr).not.toContain("SECRET_CACHE_VAL");

      // Missing cache-manifest.json rejects.
      await rm(manifestPath, { force: true });
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-cachesec1",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/cache-manifest\.json|ENOENT/i);

      // 2. Malicious tar archives (abs path, .. traversal, symlink escape) MUST reject before extraction!
      await (["abs", "dotdot", "symlink-escape"] as const).reduce(
        async (prev, kind) => {
          await prev;
          const evilSha = await makeEvilTar(goodTar, kind);
          await expect(
            preparePrivateSiblingStagedCache({
              canonicalInputs: inputs,
              canonicalOut: out,
              runId: "run-cachesec1",
              expectedArchiveSha256: {
                "runtime/workspace.tar.gz": evilSha,
              },
            }),
          ).rejects.toThrow(/unsafe|absolute|traversal|symlink|escape/i);
        },
        Promise.resolve(),
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("sanitizes summary errors, enforces calibrate pre/post model checks and smoke/run cache preflight, wires NO_COLOR, attaches URL cause, and separates main exit 1 vs 2", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-hardening-")),
    );
    const out = join(sandbox, "campaign");
    try {
      // M4: parseEvalEnv attaches { cause } on invalid MAGPIE_OLLAMA_UPSTREAM URL.
      let urlErr: Error | undefined;
      try {
        parseEvalEnv({ MAGPIE_OLLAMA_UPSTREAM: "not a valid url" });
      } catch (error: unknown) {
        urlErr = error instanceof Error ? error : undefined;
      }
      expect(urlErr).toBeDefined();
      expect(urlErr?.cause).toBeInstanceOf(Error);

      // I5: report with tampered summary.json containing secret key/value MUST NOT leak secret to stderr.
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: _makeResources(pins),
      });
      await writeFile(
        join(out, "summary.json"),
        JSON.stringify({
          schemaVersion: 1,
          SECRET_SUMMARY_KEY_4411: "SECRET_SUMMARY_VAL_5522",
        }),
        { mode: 0o600 },
      );
      const sumSecretRep = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...sumSecretRep,
        }),
      ).toBe(1);
      const sumSecretErr = sumSecretRep.stderr.join("");
      expect(sumSecretErr).toMatch(/summary\.json/i);
      expect(sumSecretErr).not.toContain("SECRET_SUMMARY_KEY_4411");
      expect(sumSecretErr).not.toContain("SECRET_SUMMARY_VAL_5522");

      // I5: corrupt summary.json MUST NOT leak raw JSON tokens to stderr.
      await writeFile(
        join(out, "summary.json"),
        '{ "secret": "CORRUPT_SUMMARY_SECRET_6633"',
        { mode: 0o600 },
      );
      const sumCorruptRep = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...sumCorruptRep,
        }),
      ).toBe(1);
      const sumCorruptErr = sumCorruptRep.stderr.join("");
      expect(sumCorruptErr).toMatch(/invalid json/i);
      expect(sumCorruptErr).not.toContain("CORRUPT_SUMMARY_SECRET_6633");
      await rm(join(out, "summary.json"), { force: true });

      // I3: smoke fails preflight BEFORE calling executePairs when cache-manifest.json is missing!
      let executePairsCalled = 0;
      const smokeNoCache = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["smoke", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          executePairs: async () => {
            executePairsCalled += 1;
            throw new Error("should not reach executePairs");
          },
          ...smokeNoCache,
        }),
      ).toBe(1);
      expect(executePairsCalled).toBe(0);
      expect(smokeNoCache.stderr.join("")).toMatch(
        /staged cache|cache-manifest/i,
      );

      // I2: calibrate pre-checks loaded model BEFORE running calibrate, AND checks AFTER calibration!
      const calOrder: string[] = [];
      let badPrecheckCalCalls = 0;
      const calBadPre = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-hardening.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          observeLoadedModel: async () => {
            return {
              modelDigest: DIG_B,
              activeContext: 32768,
            };
          },
          calibrate: async () => {
            badPrecheckCalCalls += 1;
            return _makeResources(pins);
          },
          ...calBadPre,
        }),
      ).toBe(1);
      expect(badPrecheckCalCalls).toBe(0);
      expect(calBadPre.stderr.join("")).toMatch(/active context|digest/i);

      // Good precheck -> calibrate -> postcheck order verified!
      const calGoodOrder = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-hardening.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          observeLoadedModel: async () => {
            calOrder.push("observe-model");
            return {
              modelDigest:
                "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0",
              activeContext: 131072,
            };
          },
          runL2Controls: async () => {
            calOrder.push("run-l2-controls");
            return {
              modelDigest:
                "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0",
              activeContext: 131072,
              localRoutesOnly: true,
              bareEditToolCall: { editEvents: 1, callStarts: 1 },
              legacyEditToolCall: { editEvents: 1, callStarts: 2 },
              legacyRecallVerified: true,
              legacySessionOnDisk: true,
            };
          },
          calibrate: async (targetOut) => {
            calOrder.push("calibrate");
            const resources = _makeResources(pins);
            const existing = await readEvidence(targetOut);
            await saveEvidence({
              out: targetOut,
              kind: "resources",
              value: resources,
            });
            await saveEvidence({
              out: targetOut,
              kind: "campaign",
              value: {
                ...existing.campaign,
                calibrationId: computeCalibrationId(resources),
                activeContext: 131072,
                gates: { ...existing.campaign.gates, L2: "passed" },
              },
            });
            return resources;
          },
          ...calGoodOrder,
        }),
      ).toBe(0);
      expect(calOrder[0]).toBe("observe-model");
      expect(calOrder.at(-1)).toBe("observe-model");

      // M2: unexpected runtime throw from selectOption in runEval returns exit 1 (NOT exit 2 with usage!).
      const ttyCrash = _captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: true,
          selectOption: async () => {
            throw new Error("simulated TTY runtime crash");
          },
          ...ttyCrash,
        }),
      ).toBe(1);
      expect(ttyCrash.stderr.join("")).toContain("simulated TTY runtime crash");
      expect(ttyCrash.stderr.join("")).not.toContain("Usage:");

      // M3: env.noColor === true suppresses ANSI escape sequences on stderr even when writeStderr is omitted.
      const stderrChunks: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        stderrChunks.push(
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8"),
        );
        return true;
      }) as typeof process.stderr.write;
      try {
        const noColorCode = await runEval(
          parseEvalArgs(["report", "--out", out]),
          {
            repoRoot: REPO_ROOT,
            env: parseEvalEnv({ NO_COLOR: "1" }),
            isInteractive: false,
            verifyRepoBaseline: _verifyCachedBaseline,
            writeStdout: () => {},
          },
        );
        expect(noColorCode).toBe(1);
      } finally {
        process.stderr.write = origWrite;
      }
      const noColorStderr = stderrChunks.join("");
      expect(noColorStderr.length).toBeGreaterThan(0);
      expect(noColorStderr.includes(`${String.fromCharCode(0x1b)}[`)).toBe(
        false,
      );

      // M2: main.ts exits 1 (without Usage:) on runtime errors vs exit 2 (with Usage:) on bad flags.
      let runtimeFailure: { code?: number; stderr?: string } | undefined;
      try {
        await execFileAsync(process.execPath, [
          join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
          "report",
          "--out",
          join(sandbox, "does-not-exist-campaign"),
        ]);
      } catch (error: unknown) {
        runtimeFailure = error as { code?: number; stderr?: string };
      }
      expect(runtimeFailure?.code).toBe(1);
      expect(runtimeFailure?.stderr ?? "").not.toContain("Usage:");

      let usageFailure: { code?: number; stderr?: string } | undefined;
      try {
        await execFileAsync(process.execPath, [
          join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
          "report",
          "--bad-flag",
        ]);
      } catch (error: unknown) {
        usageFailure = error as { code?: number; stderr?: string };
      }
      expect(usageFailure?.code).toBe(2);
      expect(usageFailure?.stderr ?? "").toContain("Usage:");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("allows cold Ollama (/api/ps initially empty) in calibrate and enforces post-calibration digest and 131072 context", async () => {
    const pins = await _getPins();
    const expectedDigest =
      "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-cold-ollama-")),
    );
    const out = join(sandbox, "campaign");

    const fakeCalibrate = async (targetOut: string): Promise<Resource[]> => {
      const resources = _makeResources(pins);
      const existing = await readEvidence(targetOut);
      await saveEvidence({
        out: targetOut,
        kind: "resources",
        value: resources,
      });
      await saveEvidence({
        out: targetOut,
        kind: "campaign",
        value: {
          ...existing.campaign,
          calibrationId: computeCalibrationId(resources),
          activeContext: 131072,
          gates: { ...existing.campaign.gates, L2: "passed" },
        },
      });
      return resources;
    };

    try {
      await saveEvidence({
        out,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });

      // 1. Cold Ollama pre-check (activeContext: undefined) allows calibration to run,
      //    and post-calibration loaded 131072 succeeds!
      let probeRan = false;
      const okStreams = _captureStreams();
      const okCode = await runEval(parseEvalArgs(["calibrate", "--out", out]), {
        repoRoot: REPO_ROOT,
        lockPath: join(sandbox, "cli-cold.lock"),
        isInteractive: false,
        verifyRepoBaseline: _verifyCachedBaseline,
        observeLoadedModel: async () => {
          return probeRan
            ? { modelDigest: expectedDigest, activeContext: 131072 }
            : { modelDigest: expectedDigest, activeContext: undefined };
        },
        calibrate: async (targetOut) => {
          probeRan = true;
          return fakeCalibrate(targetOut);
        },
        ...okStreams,
      });
      expect(okCode, okStreams.stderr.join("")).toBe(0);
      expect(probeRan).toBe(true);

      // 2. Post-calibration still unloaded (activeContext: undefined) MUST reject!
      const stillColdStreams = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-cold.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          observeLoadedModel: async () => {
            return { modelDigest: expectedDigest, activeContext: undefined };
          },
          calibrate: fakeCalibrate,
          ...stillColdStreams,
        }),
      ).toBe(1);
      expect(stillColdStreams.stderr.join("")).toMatch(/active context/i);

      // 3. Post-calibration mismatched context (32768) MUST reject!
      let probeRanBadCtx = false;
      const badPostCtxStreams = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-cold.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          observeLoadedModel: async () => {
            return probeRanBadCtx
              ? { modelDigest: expectedDigest, activeContext: 32768 }
              : { modelDigest: expectedDigest, activeContext: undefined };
          },
          calibrate: async (targetOut) => {
            probeRanBadCtx = true;
            return fakeCalibrate(targetOut);
          },
          ...badPostCtxStreams,
        }),
      ).toBe(1);
      expect(probeRanBadCtx).toBe(true);
      expect(badPostCtxStreams.stderr.join("")).toMatch(/active context/i);

      // 4. Cold Ollama with wrong /api/tags digest MUST fail early BEFORE calibrate runs!
      let calCallsOnBadDigest = 0;
      const badDigestStreams = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-cold.lock"),
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          observeLoadedModel: async () => {
            return { modelDigest: DIG_B, activeContext: undefined };
          },
          calibrate: async (targetOut) => {
            calCallsOnBadDigest += 1;
            return fakeCalibrate(targetOut);
          },
          ...badDigestStreams,
        }),
      ).toBe(1);
      expect(calCallsOnBadDigest).toBe(0);
      expect(badDigestStreams.stderr.join("")).toMatch(/digest/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("stages real uvx-populated uv-tools caches (pruned and unpruned) cleanly for uvx --offline while keeping strict tar-slip and workspace symlink safety", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-uv-tools-real-")),
    );
    const siteDir = join(sandbox, "pypi-site");
    const pkgDir = join(siteDir, "simple", "magpietool");
    const inputs = join(sandbox, "inputs");
    const out = join(sandbox, "campaign");
    const warmUnpruned = join(sandbox, "warm-unpruned");
    const warmPruned = join(sandbox, "warm-pruned");
    const emptyHome = join(sandbox, "empty-home");
    const whlName = "magpietool-0.1.0-py3-none-any.whl";

    await mkdir(pkgDir, { recursive: true, mode: 0o700 });
    await mkdir(join(inputs, "uv-tools"), { recursive: true, mode: 0o700 });
    await mkdir(join(inputs, "runtime"), { recursive: true, mode: 0o700 });
    await mkdir(warmUnpruned, { recursive: true, mode: 0o700 });
    await mkdir(warmPruned, { recursive: true, mode: 0o700 });
    await mkdir(emptyHome, { recursive: true, mode: 0o700 });

    // Build a real pure-Python wheel and serve it over a local PEP 503 simple index.
    await execFileAsync("python3", [
      "-c",
      [
        "import sys, zipfile",
        "with zipfile.ZipFile(sys.argv[1], 'w') as zf:",
        "  zf.writestr('magpietool/__init__.py', 'def main():\\n    print(\"magpietool 0.1.0\")\\n')",
        "  zf.writestr('magpietool-0.1.0.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: magpietool\\nVersion: 0.1.0\\n')",
        "  zf.writestr('magpietool-0.1.0.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
        "  zf.writestr('magpietool-0.1.0.dist-info/entry_points.txt', '[console_scripts]\\nmagpietool = magpietool:main\\n')",
        "  zf.writestr('magpietool-0.1.0.dist-info/RECORD', '')",
      ].join("\n"),
      join(pkgDir, whlName),
    ]);
    await writeFile(
      join(pkgDir, "index.html"),
      `<html><body><a href="${whlName}">${whlName}</a></body></html>\n`,
    );

    const pypiServer = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
        const rel = reqPath.replace(/^\/+/, "");
        const target =
          rel === "simple/magpietool" || rel === "simple/magpietool/"
            ? join(pkgDir, "index.html")
            : rel === `simple/magpietool/${whlName}`
              ? join(pkgDir, whlName)
              : undefined;
        if (target === undefined) {
          res.writeHead(404);
          res.end();
          return;
        }
        readFile(target)
          .then((bytes) => {
            res.writeHead(200, {
              "content-type": target.endsWith(".html")
                ? "text/html"
                : "application/octet-stream",
            });
            res.end(bytes);
          })
          .catch(() => {
            res.writeHead(500);
            res.end();
          });
      },
    );
    await new Promise<void>((resolveListen) => {
      pypiServer.listen(0, "127.0.0.1", () => {
        resolveListen();
      });
    });
    const addr = pypiServer.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const indexUrl = `http://127.0.0.1:${addr.port}/simple/`;

    try {
      const baseUvEnv = {
        HOME: emptyHome,
        PATH: process.env["PATH"] ?? EVAL_PATH,
        UV_NO_CONFIG: "1",
        UV_PYTHON_DOWNLOADS: "never",
      };

      // 1. Warm real uvx caches (unpruned in warmUnpruned, pruned in warmPruned like prepare.sh).
      await execFileAsync(
        "uvx",
        ["--default-index", indexUrl, "magpietool@0.1.0"],
        { env: { ...baseUvEnv, UV_CACHE_DIR: warmUnpruned } },
      );
      await execFileAsync(
        "uvx",
        ["--default-index", indexUrl, "magpietool@0.1.0"],
        { env: { ...baseUvEnv, UV_CACHE_DIR: warmPruned } },
      );
      // Verify the unpruned cache genuinely contains an absolute archive-v0/*/bin/python symlink.
      const { stdout: absLinksRaw } = await execFileAsync("python3", [
        "-c",
        [
          "import os, sys",
          "hits = []",
          "for r, ds, fs in os.walk(sys.argv[1], followlinks=False):",
          "  for n in ds + fs:",
          "    p = os.path.join(r, n)",
          "    if os.path.islink(p) and os.readlink(p).startswith('/'):",
          "      hits.append(os.path.relpath(p, sys.argv[1]))",
          "print('\\n'.join(hits))",
        ].join("\n"),
        warmUnpruned,
      ]);
      expect(absLinksRaw.trim()).toMatch(/^archive-v\d+\/[^/]+\/bin\/python/);

      // Prune ephemeral environments-v* in warmPruned (matching prepare.sh).
      await rm(join(warmPruned, "environments-v2"), {
        recursive: true,
        force: true,
      });
      await execFileAsync("uv", ["cache", "prune", "--no-config", "-q"], {
        env: { ...baseUvEnv, UV_CACHE_DIR: warmPruned },
      });

      // Shut down the local index server so all subsequent invocations are strictly offline!
      await new Promise<void>((resolveClose) => {
        pypiServer.closeAllConnections();
        pypiServer.close(() => {
          resolveClose();
        });
      });

      const smevalsTar = join(inputs, "uv-tools", "smevals-0.2.0.tar");
      const harborTar = join(inputs, "uv-tools", "harbor-0.30.0.tar");
      await execFileAsync("tar", ["-cf", smevalsTar, "-C", warmUnpruned, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      await execFileAsync("tar", ["-cf", harborTar, "-C", warmPruned, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      // Delete warm staging directories before staging & offline runs (matching prepare.sh trap).
      await rm(warmUnpruned, { recursive: true, force: true });
      await rm(warmPruned, { recursive: true, force: true });

      const expectedArchiveSha256 = {
        "uv-tools/smevals-0.2.0.tar": sha256Hex(await readFile(smevalsTar)),
        "uv-tools/harbor-0.30.0.tar": sha256Hex(await readFile(harborTar)),
      };

      // 2. Both unpruned and pruned real uvx tarballs MUST stage cleanly!
      await preparePrivateSiblingStagedCache({
        canonicalInputs: inputs,
        canonicalOut: out,
        runId: "run-uvreal1",
        expectedArchiveSha256,
      });

      const stagedDir = join(resolveSiblingRuntimeDir(out), "staged");
      const unprunedCacheDir = join(stagedDir, "uv-tools", "smevals-cache");
      const prunedCacheDir = join(stagedDir, "uv-tools", "harbor-cache");

      // I7: Immutable staged uv-tools caches verify before use, and cloning to disposable
      // scratch lets uvx --offline write environments-v2 without mutating the staged cache!
      const preRunManifest = await verifyPrivateSiblingStagedCache({
        stagedCacheDir: stagedDir,
        expectedRunId: "run-uvreal1",
        canonicalOut: out,
      });
      expect(
        preRunManifest.extractedTrees?.["uv-tools/smevals-cache"],
      ).toBeDefined();
      expect(
        preRunManifest.extractedTrees?.["uv-tools/harbor-cache"],
      ).toBeDefined();

      const scratchA = join(sandbox, "scratch-uv-a");
      const scratchB = join(sandbox, "scratch-uv-b");
      await mkdir(scratchA, { recursive: true, mode: 0o700 });
      await mkdir(scratchB, { recursive: true, mode: 0o700 });
      const writableUnpruned = await cloneVerifiedUvCacheToScratch({
        stagedCacheDir: stagedDir,
        cacheName: "smevals-cache",
        scratchDir: scratchA,
      });
      const writablePruned = await cloneVerifiedUvCacheToScratch({
        stagedCacheDir: stagedDir,
        cacheName: "harbor-cache",
        scratchDir: scratchB,
      });
      expect(writableUnpruned).not.toBe(unprunedCacheDir);
      expect(writablePruned).not.toBe(prunedCacheDir);

      // 3. Both cloned scratch caches MUST run `uvx --offline` against the dead index URL!
      const offlineUnpruned = await execFileAsync(
        "uvx",
        ["--offline", "--default-index", indexUrl, "magpietool@0.1.0"],
        {
          env: {
            ...baseUvEnv,
            UV_OFFLINE: "1",
            UV_CACHE_DIR: writableUnpruned,
          },
        },
      );
      expect(offlineUnpruned.stdout.trim()).toBe("magpietool 0.1.0");

      const offlinePruned = await execFileAsync(
        "uvx",
        ["--offline", "--default-index", indexUrl, "magpietool@0.1.0"],
        {
          env: {
            ...baseUvEnv,
            UV_OFFLINE: "1",
            UV_CACHE_DIR: writablePruned,
          },
        },
      );
      expect(offlinePruned.stdout.trim()).toBe("magpietool 0.1.0");

      // Immutable staged cache STILL passes verification after offline uvx runs!
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-uvreal1",
          canonicalOut: out,
        }),
      ).resolves.toMatchObject({ runId: "run-uvreal1" });

      // 4. Container-mounted runtime/workspace.tar.gz MUST STILL reject even archive-v0/*/bin/python absolute symlinks!
      const wsTar = join(inputs, "runtime", "workspace.tar.gz");
      await execFileAsync("python3", [
        "-c",
        [
          "import sys, tarfile",
          "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
          "  info = tarfile.TarInfo('archive-v0/abc123/bin/python')",
          "  info.type = tarfile.SYMTYPE",
          "  info.linkname = '/usr/bin/python3'",
          "  tf.addfile(info)",
        ].join("\n"),
        wsTar,
      ]);
      await expect(
        preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-uvreal1",
          expectedArchiveSha256: {
            ...expectedArchiveSha256,
            "runtime/workspace.tar.gz": sha256Hex(await readFile(wsTar)),
          },
        }),
      ).rejects.toThrow(/unsafe symlink|escape/i);
      await rm(wsTar, { force: true });

      // 5. uv-tools/*.tar MUST STILL reject unsafe symlinks and tar-slip writes through symlinks!
      const badUvCases: ReadonlyArray<readonly [string, string]> = [
        [
          "non-python target",
          "i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/etc/passwd'; tf.addfile(i)",
        ],
        [
          "dotdot in absolute target",
          "i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/../etc/python3'; tf.addfile(i)",
        ],
        [
          "disallowed member location",
          "i=tarfile.TarInfo('wheels-v8/evil'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/python3'; tf.addfile(i)",
        ],
        [
          "write through allowed python symlink",
          "import io; i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/python3'; tf.addfile(i); f=tarfile.TarInfo('archive-v0/id1/bin/python/pwn'); f.size=3; tf.addfile(f, io.BytesIO(b'pwn'))",
        ],
        [
          "overwrite allowed python symlink",
          "import io; i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/python3'; tf.addfile(i); f=tarfile.TarInfo('archive-v0/id1/bin/python'); f.size=3; tf.addfile(f, io.BytesIO(b'pwn'))",
        ],
        [
          "relative escape symlink",
          "i=tarfile.TarInfo('archive-v0/id1/link'); i.type=tarfile.SYMTYPE; i.linkname='../../../outside'; tf.addfile(i)",
        ],
      ];
      await badUvCases.reduce(async (previous, [_name, snippet]) => {
        await previous;
        await execFileAsync("python3", [
          "-c",
          `import sys, tarfile\nwith tarfile.open(sys.argv[1], 'w') as tf:\n  ${snippet}\n`,
          smevalsTar,
        ]);
        await expect(
          preparePrivateSiblingStagedCache({
            canonicalInputs: inputs,
            canonicalOut: out,
            runId: "run-uvreal1",
            expectedArchiveSha256: {
              ...expectedArchiveSha256,
              "uv-tools/smevals-0.2.0.tar": sha256Hex(
                await readFile(smevalsTar),
              ),
            },
          }),
        ).rejects.toThrow(/symlink|unsafe|escape|travers/i);
      }, Promise.resolve());
    } finally {
      await new Promise<void>((resolveClose) => {
        pypiServer.closeAllConnections();
        pypiServer.close(() => {
          resolveClose();
        });
      }).catch(() => {});
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 45_000);

  it("indexes and verifies extracted runtime/workspace and uv-tools trees and rejects mutations, truncations, mode/symlink changes, or extra files", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-staged-extracted-i7-")),
    );
    const inputs = join(sandbox, "inputs");
    const out = join(sandbox, "campaign");
    const packRoot = join(sandbox, "pack");
    try {
      await mkdir(join(inputs, "runtime"), { recursive: true, mode: 0o700 });
      await mkdir(join(inputs, "uv-tools"), { recursive: true, mode: 0o700 });
      await mkdir(join(packRoot, "ws", "scripts"), { recursive: true });
      await writeFile(
        join(packRoot, "ws", "scripts", "entry.ts"),
        "export const ok = true;\n",
        { mode: 0o644 },
      );
      await writeFile(
        join(packRoot, "ws", "scripts", "other.ts"),
        "export const other = 1;\n",
        { mode: 0o644 },
      );
      await symlink("entry.ts", join(packRoot, "ws", "scripts", "entry-link"));
      await execFileAsync("tar", [
        "-czf",
        join(inputs, "runtime", "workspace.tar.gz"),
        "-C",
        join(packRoot, "ws"),
        ".",
      ]);

      await mkdir(join(packRoot, "smevals", "wheels"), { recursive: true });
      await writeFile(
        join(packRoot, "smevals", "wheels", "smevals.whl"),
        "smevals-bytes\n",
        { mode: 0o644 },
      );
      await execFileAsync("tar", [
        "-cf",
        join(inputs, "uv-tools", "smevals-0.2.0.tar"),
        "-C",
        join(packRoot, "smevals"),
        ".",
      ]);

      await mkdir(join(packRoot, "harbor", "wheels"), { recursive: true });
      await writeFile(
        join(packRoot, "harbor", "wheels", "harbor.whl"),
        "harbor-bytes\n",
        { mode: 0o644 },
      );
      await execFileAsync("tar", [
        "-cf",
        join(inputs, "uv-tools", "harbor-0.30.0.tar"),
        "-C",
        join(packRoot, "harbor"),
        ".",
      ]);

      const expectedArchiveSha256 = {
        "runtime/workspace.tar.gz": sha256Hex(
          await readFile(join(inputs, "runtime", "workspace.tar.gz")),
        ),
        "uv-tools/smevals-0.2.0.tar": sha256Hex(
          await readFile(join(inputs, "uv-tools", "smevals-0.2.0.tar")),
        ),
        "uv-tools/harbor-0.30.0.tar": sha256Hex(
          await readFile(join(inputs, "uv-tools", "harbor-0.30.0.tar")),
        ),
      };

      const restageClean = async (): Promise<string> => {
        await preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-i7verify",
          expectedArchiveSha256,
        });
        return join(resolveSiblingRuntimeDir(out), "staged");
      };

      const stagedDir = await restageClean();
      const verified = await verifyPrivateSiblingStagedCache({
        stagedCacheDir: stagedDir,
        expectedRunId: "run-i7verify",
        canonicalOut: out,
      });
      expect(verified.extractedTrees?.["runtime/workspace"]).toBeDefined();
      expect(verified.extractedTrees?.["uv-tools/smevals-cache"]).toBeDefined();
      expect(verified.extractedTrees?.["uv-tools/harbor-cache"]).toBeDefined();

      // 1. Mutate file inside extracted runtime/workspace/.
      const wsEntry = join(
        stagedDir,
        "runtime",
        "workspace",
        "scripts",
        "entry.ts",
      );
      await writeFile(wsEntry, "export const ok = false;\n", { mode: 0o644 });
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 2. Truncate file inside extracted runtime/workspace/.
      await restageClean();
      await writeFile(wsEntry, "", { mode: 0o644 });
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 3. Add extra file inside extracted runtime/workspace/.
      await restageClean();
      await writeFile(
        join(stagedDir, "runtime", "workspace", "scripts", "extra.ts"),
        "export const pwn = true;\n",
        { mode: 0o644 },
      );
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 4. Change file mode inside extracted runtime/workspace/.
      await restageClean();
      await chmod(wsEntry, 0o755);
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 5. Retarget symlink inside extracted runtime/workspace/.
      await restageClean();
      const wsLink = join(
        stagedDir,
        "runtime",
        "workspace",
        "scripts",
        "entry-link",
      );
      await rm(wsLink, { force: true });
      await symlink("other.ts", wsLink);
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 6. Mutate file inside extracted uv-tools/harbor-cache/.
      await restageClean();
      await writeFile(
        join(stagedDir, "uv-tools", "harbor-cache", "wheels", "harbor.whl"),
        "tampered-harbor\n",
        { mode: 0o644 },
      );
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 7. Truncate file inside extracted uv-tools/smevals-cache/.
      await restageClean();
      await writeFile(
        join(stagedDir, "uv-tools", "smevals-cache", "wheels", "smevals.whl"),
        "",
        { mode: 0o644 },
      );
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 8. Add extra file inside extracted uv-tools/harbor-cache/.
      await restageClean();
      await writeFile(
        join(stagedDir, "uv-tools", "harbor-cache", "extra-wheel.whl"),
        "extra\n",
        { mode: 0o644 },
      );
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|tree|mismatch/i);

      // 9. Stripping extractedTrees from cache-manifest.json while archives/trees exist must fail closed.
      await restageClean();
      const manifestPath = join(stagedDir, "cache-manifest.json");
      const rawManifest = JSON.parse(
        await readFile(manifestPath, "utf8"),
      ) as Record<string, unknown>;
      delete rawManifest["extractedTrees"];
      await writeFile(
        manifestPath,
        `${JSON.stringify(rawManifest, undefined, 2)}\n`,
        {
          mode: 0o600,
        },
      );
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-i7verify",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/extracted|missing/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps gates.L2 pending and writes no resources when final calibrate model observation fails (I4) and enforces machine-wide lock contention across two campaign destinations (I5)", async () => {
    const pins = await _getPins();
    const expectedDigest =
      "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-i4-i5-")),
    );
    const outI4 = join(sandbox, "campaign-i4");
    const outLockA = join(sandbox, "campaign-lock-a");
    const outLockB = join(sandbox, "campaign-lock-b");
    const sharedLockPath = join(sandbox, "shared-machine.lock");

    // Local fake Ollama server for real calibrate() probes (no deps.calibrate stub!).
    const fakeOllama = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (req.url === "/api/tags") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                models: [
                  {
                    name: "inkling-2-mini-128k:latest",
                    digest: expectedDigest.slice("sha256:".length),
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === "/api/ps") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                models: [
                  {
                    name: "inkling-2-mini-128k:latest",
                    digest: expectedDigest.slice("sha256:".length),
                    context_length: 131072,
                  },
                ],
              }),
            );
            return;
          }
          const raw = Buffer.concat(chunks);
          const promptTokens = Math.max(10, Math.floor(raw.byteLength / 10));
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            [
              'data: {"id":"chatcmpl-i4","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n',
              'data: {"id":"chatcmpl-i4","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
              `data: {"id":"chatcmpl-i4","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":1,"total_tokens":${promptTokens + 1}}}\n\n`,
              "data: [DONE]\n\n",
            ].join(""),
          );
        });
      },
    );
    await new Promise<void>((resolveListen) => {
      fakeOllama.listen(0, "127.0.0.1", () => {
        resolveListen();
      });
    });
    const addr = fakeOllama.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const fakeEnv = parseEvalEnv({
      MAGPIE_OLLAMA_UPSTREAM: `http://127.0.0.1:${addr.port}`,
    });

    try {
      // --- I4: Failing final mandatory observation through public CLI ---
      await saveEvidence({
        out: outI4,
        kind: "campaign",
        value: _makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      let observeCalls = 0;
      const i4Streams = _captureStreams();
      const i4Exit = await runEval(
        parseEvalArgs(["calibrate", "--out", outI4]),
        {
          repoRoot: REPO_ROOT,
          env: fakeEnv,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          lockPath: join(sandbox, "i4.lock"),
          runL2Controls: async () => {
            return {
              modelDigest: expectedDigest,
              activeContext: 131072,
              localRoutesOnly: true,
              bareEditToolCall: { editEvents: 1, callStarts: 1 },
              legacyEditToolCall: { editEvents: 1, callStarts: 2 },
              legacyRecallVerified: true,
              legacySessionOnDisk: true,
            };
          },
          observeLoadedModel: async () => {
            observeCalls += 1;
            // Pre-check succeeds; final post-calibration check drifts to 32768!
            return observeCalls === 1
              ? { modelDigest: expectedDigest, activeContext: undefined }
              : { modelDigest: expectedDigest, activeContext: 32768 };
          },
          ...i4Streams,
        },
      );
      expect(i4Exit).toBe(1);
      expect(observeCalls).toBe(2);
      expect(i4Streams.stderr.join("")).toMatch(/active context/i);
      const afterI4 = await readEvidence(outI4);
      expect(afterI4.campaign.gates.L2).toBe("pending");
      expect(afterI4.campaign.calibrationId).toEqual({ status: "pending" });
      await expect(lstat(join(outI4, "resources.json"))).rejects.toThrow();
      // Lock released in finally even on failure.
      await expect(lstat(join(sandbox, "i4.lock"))).rejects.toThrow();

      // --- I5: Machine-wide lock contention across two campaign destinations ---
      await saveEvidence({
        out: outLockA,
        kind: "campaign",
        value: {
          ..._makeCampaign(pins, {
            L1: "passed",
            L2: "pending",
            L3: "pending",
            L4: "pending",
            L5: "pending",
          }),
          runId: "run-locka01",
        },
      });
      await saveEvidence({
        out: outLockB,
        kind: "campaign",
        value: {
          ..._makeCampaign(pins, {
            L1: "passed",
            L2: "pending",
            L3: "pending",
            L4: "pending",
            L5: "pending",
          }),
          runId: "run-lockb02",
        },
      });

      let holdProbeEntered: (() => void) | undefined;
      const probeEntered = new Promise<void>((resolveEntered) => {
        holdProbeEntered = resolveEntered;
      });
      let releaseProbeA: (() => void) | undefined;
      const probeGate = new Promise<void>((resolveRelease) => {
        releaseProbeA = resolveRelease;
      });

      const calAStreams = _captureStreams();
      const calAPromise = runEval(
        parseEvalArgs(["calibrate", "--out", outLockA]),
        {
          repoRoot: REPO_ROOT,
          env: fakeEnv,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          lockPath: sharedLockPath,
          observeLoadedModel: async () => {
            return { modelDigest: expectedDigest, activeContext: 131072 };
          },
          calibrate: async (targetOut) => {
            holdProbeEntered?.();
            await probeGate;
            const resources = _makeResources(pins);
            const existing = await readEvidence(targetOut);
            await saveEvidence({
              out: targetOut,
              kind: "resources",
              value: resources,
            });
            await saveEvidence({
              out: targetOut,
              kind: "campaign",
              value: {
                ...existing.campaign,
                calibrationId: computeCalibrationId(resources),
                activeContext: 131072,
                gates: { ...existing.campaign.gates, L2: "passed" },
              },
            });
            return resources;
          },
          ...calAStreams,
        },
      );

      await probeEntered;
      // Lock file MUST already exist while campaign A is calibrating.
      expect((await lstat(sharedLockPath)).isFile()).toBe(true);

      // Concurrent calibrate on a DIFFERENT destination (outLockB) MUST fail with lock contention.
      let calBCalls = 0;
      const calBStreams = _captureStreams();
      const calBExit = await runEval(
        parseEvalArgs(["calibrate", "--out", outLockB]),
        {
          repoRoot: REPO_ROOT,
          env: fakeEnv,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          lockPath: sharedLockPath,
          observeLoadedModel: async () => {
            return { modelDigest: expectedDigest, activeContext: 131072 };
          },
          calibrate: async () => {
            calBCalls += 1;
            return _makeResources(pins);
          },
          ...calBStreams,
        },
      );
      expect(calBExit).toBe(1);
      expect(calBCalls).toBe(0);
      expect(calBStreams.stderr.join("")).toMatch(/lock/i);

      // Release campaign A and verify it completes cleanly and releases the lock.
      releaseProbeA?.();
      expect(await calAPromise, calAStreams.stderr.join("")).toBe(0);
      await expect(lstat(sharedLockPath)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolveClose) => {
        fakeOllama.close(() => {
          resolveClose();
        });
      });
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 45_000);

  it("sanitizes sentinel-bearing native subprocess stderr failures across CLI streams and retained evidence (I18)", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-i18-")),
    );
    const out = join(sandbox, "campaign");
    const sentinel = "SENTINEL_CLI_SUBPROCESS_STDERR_LEAK_773";
    const binDir = join(sandbox, "bin");
    const workDir = join(sandbox, "work");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const fakeDocker = join(binDir, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\necho "${sentinel} ${sandbox}/secret.txt" >&2\nexit 19\n`,
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);
    const seededCampaign = _makeCampaign(pins, {
      L1: "passed",
      L2: "passed",
      L3: "pending",
      L4: "pending",
      L5: "pending",
    });
    try {
      await saveEvidence({
        out,
        kind: "campaign",
        value: seededCampaign,
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: _makeResources(pins),
      });
      const runtimeDir = resolveSiblingRuntimeDir(out);
      const stagedDir = join(runtimeDir, "staged");
      await mkdir(stagedDir, { recursive: true, mode: 0o755 });
      await writeFile(
        join(stagedDir, "cache-manifest.json"),
        `${JSON.stringify({ schemaVersion: 1, runId: seededCampaign.runId, entries: {} }, undefined, 2)}\n`,
        { mode: 0o600 },
      );

      // 1. Raw Node execFile subprocess error carrying a secret sentinel in message and stderr.
      const streams = _captureStreams();
      const exitCode = await runEval(parseEvalArgs(["smoke", "--out", out]), {
        repoRoot: REPO_ROOT,
        lockPath: join(sandbox, "i18.lock"),
        isInteractive: false,
        verifyRepoBaseline: _verifyCachedBaseline,
        executePairs: async () => {
          const fakeSubprocErr = Object.assign(
            new Error(`Command failed: docker compose up\n${sentinel}\n`),
            {
              cmd: `docker compose -f ${sandbox}/compose.yaml up`,
              code: 1,
              stderr: `${sentinel}\n`,
            },
          );
          throw fakeSubprocErr;
        },
        ...streams,
      });
      expect(exitCode).toBe(1);
      const stdoutText = streams.stdout.join("");
      const stderrText = streams.stderr.join("");
      expect(stdoutText).toBe("");
      expect(stderrText).not.toContain(sentinel);
      expect(stderrText).not.toContain(sandbox);
      expect(stderrText).toMatch(/process_error|subprocess/i);
      expect(stderrText).toMatch(/retry/i);

      // 2. Real innerContainer subprocess failure bubbling through CLI must stay sanitized end-to-end.
      const { provisionInnerContainer } =
        await import("../campaign/innerContainer.ts");
      const firstSlot = buildSchedule(seededCampaign.contractId, {
        root: REPO_ROOT,
      })[0]!;
      const realStreams = _captureStreams();
      const realExit = await runEval(parseEvalArgs(["smoke", "--out", out]), {
        repoRoot: REPO_ROOT,
        lockPath: join(sandbox, "i18-real.lock"),
        isInteractive: false,
        verifyRepoBaseline: _verifyCachedBaseline,
        executePairs: async () => {
          await provisionInnerContainer({
            slot: firstSlot,
            campaign: seededCampaign,
            stagedCacheDir: stagedDir,
            repoRoot: REPO_ROOT,
            workRoot: workDir,
            upstream: new URL("http://127.0.0.1:11434"),
            dockerHost: "unix:///tmp/fake-i18-cli.sock",
            dockerComposePluginPath: fakeDocker,
            toolPath: `${binDir}:/usr/bin:/bin`,
          });
          throw new Error("unreachable");
        },
        ...realStreams,
      });
      expect(realExit).toBe(1);
      expect(realStreams.stdout.join("")).toBe("");
      const realStderr = realStreams.stderr.join("");
      expect(realStderr).not.toContain(sentinel);
      expect(realStderr).not.toContain(sandbox);
      expect(realStderr).toMatch(/process_error/i);
      expect(realStderr).toMatch(/inner-compose/i);
      expect(realStderr).toMatch(/retry/i);

      // Verify no retained evidence file in `out` contains the raw sentinel text.
      const retainedFiles = await readdir(out);
      const retainedContents = await Promise.all(
        retainedFiles.map((file) => {
          return readFile(join(out, file), "utf8");
        }),
      );
      expect(retainedContents.join("\n")).not.toContain(sentinel);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects tampered campaign.calibrationId and tampered resource steps on both resume and L5 replay (I15)", async () => {
    const pins = await _getPins();
    const canonicalResources = _makeResources(pins);
    const validCalibrationId = computeCalibrationId(canonicalResources);

    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-i15-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "i15.lock");
    try {
      const baseCampaign: Campaign = {
        ..._makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "passed",
          L4: "passed",
          L5: "pending",
        }),
        calibrationId: validCalibrationId,
      };
      const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
      await saveEvidence({ out, kind: "campaign", value: baseCampaign });
      await saveEvidence({ out, kind: "resources", value: canonicalResources });
      await allSlots.reduce(async (prev, slot) => {
        await prev;
        await saveEvidence({
          out,
          kind: "attempt",
          value: _makeZeroWinAttempt({
            runId: baseCampaign.runId,
            slot,
            pins,
          }),
        });
      }, Promise.resolve());

      // Baseline valid archive passes both recovery and L5 replay.
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).resolves.toBeDefined();
      const validReplay = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...validReplay,
        }),
      ).toBe(0);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("passed");

      // 1. Tamper ONLY campaign.calibrationId to 64 zeroes and reset L5 to pending.
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...baseCampaign,
          calibrationId: "0".repeat(64),
          gates: { ...baseCampaign.gates, L5: "pending" },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/calibration/i);
      const zeroIdReplay = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...zeroIdReplay,
        }),
      ).toBe(1);
      expect(zeroIdReplay.stderr.join("")).toMatch(/calibration/i);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");

      // 2. Tamper an intermediate step's configId AND recompute campaign.calibrationId.
      const tamperedConfigResources = canonicalResources.map((item, idx) => {
        return idx === 3 ? { ...item, configId: "f".repeat(64) } : item;
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: tamperedConfigResources,
      });
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...baseCampaign,
          calibrationId: sha256Hex(canonicalizeJson(tamperedConfigResources)),
          gates: { ...baseCampaign.gates, L5: "pending" },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/configId|calibration/i);
      const tamperedConfigReplay = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...tamperedConfigReplay,
        }),
      ).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");

      // 3. Tamper an ordered resource SHA-256 in step 1 AND recompute calibrationId.
      const tamperedHashResources = canonicalResources.map((item, idx) => {
        if (idx !== 1) {
          return item;
        }
        return {
          ...item,
          orderedResources: item.orderedResources.map((entry, entryIdx) => {
            return entryIdx === 0
              ? { ...entry, sha256: "e".repeat(64) }
              : entry;
          }),
        };
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: tamperedHashResources,
      });
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...baseCampaign,
          calibrationId: sha256Hex(canonicalizeJson(tamperedHashResources)),
          gates: { ...baseCampaign.gates, L5: "pending" },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: _verifyCachedBaseline,
        }),
      ).rejects.toThrow(/calibration|orderedResources|step/i);
      const tamperedHashReplay = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          ...tamperedHashReplay,
        }),
      ).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects tampered duplicate 1/2 ordinals during L5 replay without promoting L5 (I16)", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-i16-")),
    );
    const out = join(sandbox, "campaign");
    try {
      const baseCampaign = _makeCampaign(pins, {
        L1: "passed",
        L2: "passed",
        L3: "passed",
        L4: "passed",
        L5: "pending",
      });
      const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
      await saveEvidence({ out, kind: "campaign", value: baseCampaign });
      await saveEvidence({
        out,
        kind: "resources",
        value: _makeResources(pins),
      });
      await allSlots.reduce(async (prev, slot) => {
        await prev;
        const firstArm = slot.pairOrder === "AB" ? "bare-pi" : "magpie-legacy";
        await saveEvidence({
          out,
          kind: "attempt",
          value: {
            ..._makeZeroWinAttempt({
              runId: baseCampaign.runId,
              slot,
              pins,
            }),
            actualOrder: slot.arm === firstArm ? 1 : 2,
          },
        });
      }, Promise.resolve());

      const replayStreams = _captureStreams();
      const exitCode = await runEval(parseEvalArgs(["report", "--out", out]), {
        repoRoot: REPO_ROOT,
        isInteractive: false,
        verifyRepoBaseline: _verifyCachedBaseline,
        ...replayStreams,
      });
      expect(exitCode).toBe(1);
      const summary = JSON.parse(replayStreams.stdout.join("")) as Summary;
      expect(summary.complete).toBe(false);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("pin_mismatch");
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("N1: CLI calibrate rejects recalibration on a populated campaign with existing scored attempts without overwriting provenance", async () => {
    const pins = await _getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-n1-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "cli-n1.lock");
    try {
      const baseCampaign = _makeCampaign(pins, {
        L1: "passed",
        L2: "passed",
        L3: "passed",
        L4: "pending",
        L5: "pending",
      });
      const origResources = _makeResources(pins);
      const firstSlot = buildSchedule(pins.commonId, { root: REPO_ROOT })[0]!;
      await saveEvidence({ out, kind: "campaign", value: baseCampaign });
      await saveEvidence({ out, kind: "resources", value: origResources });
      await saveEvidence({
        out,
        kind: "attempt",
        value: _makeZeroWinAttempt({
          runId: baseCampaign.runId,
          slot: firstSlot,
          pins,
        }),
      });

      let calibrateInvoked = false;
      const streams = _captureStreams();
      const exitCode = await runEval(
        parseEvalArgs(["calibrate", "--out", out]),
        {
          repoRoot: REPO_ROOT,
          lockPath,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          calibrate: async () => {
            calibrateInvoked = true;
            return origResources;
          },
          ...streams,
        },
      );
      expect(exitCode).toBe(1);
      expect(calibrateInvoked).toBe(false);
      expect(streams.stderr.join("")).toMatch(/recalibrat|populated|scored/i);
      const after = await readEvidence(out);
      expect(after.campaign.calibrationId).toBe(baseCampaign.calibrationId);
      expect(after.resources).toEqual(origResources);
      expect(after.attempts).toHaveLength(1);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("N10: preserves retained Compose project name and logical relative recovery record path on stage CLI stderr without leaking host paths", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-n10-")),
    );
    const inputs = join(sandbox, "inputs");
    const out = join(sandbox, "campaign");
    await mkdir(inputs, { recursive: true, mode: 0o700 });
    try {
      const projectName = "magpie-l1-outer-constraints-deadbeef";
      const dockerTmpRoot = resolveDockerMountTempRoot();
      const logicalRecord = formatL1RecoveryRecordLocation(
        join(
          dockerTmpRoot,
          "magpie-l1-iso-cli-n10",
          "outer-constraints-scheduling",
        ),
      );
      expect(logicalRecord).toBe(
        "$DOCKER_TMP/magpie-l1-iso-cli-n10/outer-constraints-scheduling/cleanup-recovery.json",
      );

      // 1. Stage teardown failure formatted with $DOCKER_TMP logical root passes through
      //    CLI stderr intact (no truncation, no <redacted-path>) while hiding host paths.
      const logicalStreams = _captureStreams();
      const logicalExit = await runEval(
        parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          stageInputs: async () => {
            throw new Error(
              `L1 isolation, readability, env sterility, and denial controls failed (stop_unconfirmed; retained Compose project ${projectName}; recovery record: ${logicalRecord}).`,
            );
          },
          ...logicalStreams,
        },
      );
      expect(logicalExit).toBe(1);
      expect(logicalStreams.stdout.join("")).toBe("");
      const logicalStderr = logicalStreams.stderr.join("");
      expect(logicalStderr).toContain("stop_unconfirmed");
      expect(logicalStderr).toContain(projectName);
      expect(logicalStderr).toContain(logicalRecord);
      expect(logicalStderr).not.toContain("recovery record: <redacted-path>");
      expect(logicalStderr).not.toContain(sandbox);
      expect(logicalStderr).not.toMatch(/\/(?:Users|home)\//);

      // 2. Even if an error embeds a macOS Docker temp host path alongside another
      //    personal host path, CLI stderr preserves the $DOCKER_TMP relative record path
      //    while still redacting personal host paths.
      const rawMacPath =
        "/Users/example/.cache/avandar-magpie-docker-tmp/magpie-l1-iso-raw/outer-constraints/cleanup-recovery.json";
      const rawStreams = _captureStreams();
      const rawExit = await runEval(
        parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: _verifyCachedBaseline,
          stageInputs: async () => {
            throw new Error(
              `L1 controls failed (stop_unconfirmed; retained Compose project ${projectName}; recovery record: ${rawMacPath}; note: /Users/example/.ssh/id_rsa).`,
            );
          },
          ...rawStreams,
        },
      );
      expect(rawExit).toBe(1);
      const rawStderr = rawStreams.stderr.join("");
      expect(rawStderr).toContain(projectName);
      expect(rawStderr).toContain(
        "$DOCKER_TMP/magpie-l1-iso-raw/outer-constraints/cleanup-recovery.json",
      );
      expect(rawStderr).toContain("note: <redacted-path>");
      expect(rawStderr).not.toContain("/Users/example");
      expect(rawStderr).not.toContain(sandbox);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
