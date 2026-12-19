import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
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
import {
  computeCampaignCleanInputHashes,
  computeCampaignSourceHashes,
  resolveSiblingRuntimeDir,
} from "../campaign/recovery.ts";
import { readEvidence, saveEvidence } from "../evidence/evidence.ts";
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
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import { buildEvalHelp, parseEvalArgs, runEval } from "./cli.ts";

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
  const cal = JSON.parse(calRaw) as {
    bareId: string;
    legacyId: string;
    commonId: string;
  };
  cachedPins = {
    bareId: cal.bareId,
    legacyId: cal.legacyId,
    commonId: cal.commonId,
    scheduleId: loadScheduleManifest(REPO_ROOT).scheduleId,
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
    calibrationId: gates.L2 === "passed" ? HEX_C : { status: "pending" },
    gates,
    logicalRoots: {
      inputs: "$INPUTS",
      scratch: "$SCRATCH",
      campaign: "$CAMPAIGN",
    },
  };
}

/** Builds calibrated arm A and arm B `Resource[]` matching `pins`. */
function _makeResources(pins: Readonly<RepoPins>): Resource[] {
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  const makeOne = (
    arm: "bare-pi" | "magpie-legacy",
    configId: string,
  ): Resource => {
    const label = arm === "bare-pi" ? "bare" : "addendum";
    const childArgv = buildCalibrationChildArgv(label);
    const wrapperArgv: ArgvToken[] =
      buildAllowedWrapperArgv({ arm, calibrationLabel: label })[0] ?? [];
    const orderedResources = getExpectedOrderedResources(label).map(
      (entry, index) => {
        return { ...entry, order: index + 1, sha256: pins.commonId };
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
      toolFingerprints: [{ name: "read", sha256: pins.commonId, bytes: 684 }],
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
  return [
    makeOne("bare-pi", pins.bareId),
    makeOne("magpie-legacy", pins.legacyId),
  ];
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
            calibrationId: HEX_C,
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
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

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

      // Non-interactive missing --out and missing --inputs.
      const noOut = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["report"]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noOut,
        }),
      ).toBe(2);
      expect(noOut.stderr.join("")).toContain("--out");

      const noInputs = _captureStreams();
      expect(
        await runEval(parseEvalArgs(["stage", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noInputs,
        }),
      ).toBe(2);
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
  });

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
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
