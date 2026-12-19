import fsPromises, {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EVAL_CWD,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import { buildSchedule } from "../schedule/schedule.ts";
import {
  assertNoLeakedBytes,
  cleanupOwnedScratch,
  createOwnedScratch,
  expandLogicalPath,
  readEvidence,
  saveEvidence,
} from "./evidence.ts";
import {
  ATTEMPT_SCHEMA,
  buildAllowedWrapperArgv,
  buildCalibrationChildArgv,
  CALIBRATION_LABELS,
  EXECUTION_SCHEMA,
  getExpectedOrderedResources,
  PINNED_PI_BIN_PATH,
  PINNED_VCC_ENTRY_PATH,
  RESOURCE_SCHEMA,
} from "./schemas.ts";
import type {
  ArgvToken,
  Attempt,
  CalibrationLabel,
  Campaign,
  Resource,
  Summary,
} from "./schemas.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const HEX_D = "d".repeat(64);
const DIG_A = `sha256:${HEX_A}`;
const DIG_B = `sha256:${HEX_B}`;
const ISOLATED_TOKEN = `.pi-isolated-${"0123456789abcdef".repeat(2)}`;

/** Builds a valid minimal `Campaign` evidence record. */
function _makeCampaign(): Campaign {
  return {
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
}

/** Builds a valid `Summary` evidence record. */
function _makeSummary(): Summary {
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

/** Builds a valid `Resource` record for bare-pi, magpie-legacy, or a calibration step. */
function _makeResource(
  options: {
    arm?: "bare-pi" | "magpie-legacy";
    calibrationLabel?: CalibrationLabel;
    calibrationStep?: number;
    directProbe?: boolean;
  } = {},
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
  const launch = `${EVAL_HOME_DIR}/launch` as const;
  const orderedResources = getExpectedOrderedResources(effectiveLabel).map(
    (entry, index) => {
      return {
        ...entry,
        order: index + 1,
        sha256: HEX_A,
      };
    },
  );
  return {
    schemaVersion: 1,
    arm,
    configId: HEX_A,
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
    toolFingerprints: [{ name: "read", sha256: HEX_A, bytes: 684 }],
    sectionFingerprints: [{ name: "preamble", sha256: HEX_B, bytes: 126 }],
    resourceByteCounts: {
      systemPromptBytes: 2148,
      toolsTotalBytes: 2836,
      addendumBytes: 0,
      totalBytes: 4984,
    },
    initialServerTokens: { status: "observed", value: 900 },
    calibrationStep,
    calibrationLabel,
    signedCalibrationDeltas: {
      bytes: { status: "observed", value: 0 },
      serverTokens: { status: "observed", value: 0 },
    },
  };
}

/** Builds a valid `Attempt` record for the given slot index and outcome kind. */
function _makeAttempt(mode: "complete" | "failed" | "incomplete"): Attempt {
  const slot =
    buildSchedule(HEX_A)[mode === "complete" ? 0 : mode === "failed" ? 1 : 2];
  if (slot === undefined) {
    throw new Error("missing slot");
  }
  const obs = (value: number) => {
    return { status: "observed" as const, value };
  };
  const unk = { status: "unknown" as const, reason: "drain_failed" as const };
  return {
    schemaVersion: 1,
    campaignId: "run-20261219a",
    slot,
    attemptGroup: 1,
    valid: mode !== "incomplete",
    invalidationReasons: mode === "incomplete" ? ["drain_failed"] : [],
    fixtureOrInstructionHash: DIG_A,
    verifierHash: DIG_B,
    configId: HEX_A,
    actualOrder: slot.order,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T05:00:00.000Z",
    elapsedMs: mode === "failed" ? 12000 : 8500,
    terminationLatencyMs: mode === "incomplete" ? unk : obs(15),
    taskBytes: 420,
    firstRequestFingerprints:
      mode === "incomplete"
        ? unk
        : {
            systemPromptSha256: HEX_A,
            systemPromptBytes: 2148,
            toolsSha256: HEX_B,
            toolsBytes: 2836,
          },
    pairedOverheadInputs: {
      calibrationStepBytes: obs(4984),
      firstPromptTokens: mode === "incomplete" ? unk : obs(1050),
      taskBytes: 420,
    },
    execution: {
      exitCode: mode === "complete" ? 0 : mode === "failed" ? 0 : null,
      signal: mode === "incomplete" ? "SIGKILL" : null,
      supervisorTimeout: mode === "incomplete",
      nativeTimeout: false,
      terminalReason:
        mode === "incomplete" ? "supervisor_timeout" : "normal_stop",
      turns: obs(2),
      requestedCalls: obs(1),
      callStarts: obs(1),
      callFailures: obs(0),
      errors: obs(0),
      guardEvents: obs(0),
      editEvents: obs(1),
      compactionEvents: obs(0),
      requests: obs(2),
      firstPromptTokens: mode === "incomplete" ? unk : obs(1050),
      inputTokens: mode === "incomplete" ? unk : obs(2100),
      cacheReadTokens: mode === "incomplete" ? unk : obs(800),
      cacheWriteTokens: mode === "incomplete" ? unk : obs(0),
      outputTokens: mode === "incomplete" ? unk : obs(250),
      interruptedRequests: obs(mode === "incomplete" ? 1 : 0),
      drainedRequests: obs(0),
      deliveredBytes: obs(512),
      counterSource: mode === "incomplete" ? "none" : "relay_and_pi",
      coverage: mode === "incomplete" ? "partial" : "complete",
    },
    grade: {
      nativeRunId: "smevals-run-0001",
      nativeGradeOrTrialId: mode === "incomplete" ? null : "grade-default-0001",
      collected: mode === "incomplete" ? unk : obs(5),
      passed: mode === "complete" ? obs(5) : mode === "failed" ? obs(3) : unk,
      failed: mode === "complete" ? obs(0) : mode === "failed" ? obs(2) : unk,
      verifierStatus:
        mode === "complete"
          ? "passed"
          : mode === "failed"
            ? "failed"
            : "missing",
      outcome:
        mode === "complete"
          ? "pass"
          : mode === "failed"
            ? "fail"
            : "incomplete",
      reward: mode === "complete" ? 1 : mode === "failed" ? 0 : null,
      timedPass: mode === "complete",
      successAfterTimeout: false,
      complete: mode !== "incomplete",
      reasonCodes:
        mode === "complete"
          ? ["ok"]
          : mode === "failed"
            ? ["task_failed"]
            : ["missing_grade"],
    },
  };
}

/** Captures error text from a rejected promise. */
async function _expectRejectMessage(
  promise: Promise<unknown>,
): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected promise to reject.");
}

describe("sanitized evidence validation and persistence", () => {
  it("rejects leaks before persistence", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-leak-")),
    );
    const out = join(sandbox, "campaign");
    await mkdir(out, { mode: 0o700 });
    try {
      const secrets = [
        "sk-live-secret999xyz",
        "prefix /Users/alice/private/key.pem",
        "Authorization: Bearer topsecret88",
        "my-secret-value-777",
        "Sure! Here is the assistant reply.",
        "Repair src/filter.js raw prompt text",
        "secret_nested_key_42",
        "ghs_1234567890abcdef",
        "github_pat_11abcdef0123456789",
        ISOLATED_TOKEN,
        "x".repeat(200),
      ] as const;

      const cases: Array<{ kind: string; value: unknown; secret: string }> = [
        {
          kind: "campaign",
          value: { ..._makeCampaign(), runId: secrets[0] },
          secret: secrets[0],
        },
        {
          kind: "campaign",
          value: { ..._makeCampaign(), machineClass: secrets[1] },
          secret: secrets[1],
        },
        {
          kind: "campaign",
          value: { ..._makeCampaign(), runId: `run-${secrets[7]}` },
          secret: secrets[7],
        },
        {
          kind: "campaign",
          value: { ..._makeCampaign(), runId: secrets[10] },
          secret: secrets[10],
        },
        {
          kind: "campaign",
          value: { ..._makeCampaign(), runId: "run-secretkey1234" },
          secret: "secretkey1234",
        },
        {
          kind: "resources",
          value: [
            { ..._makeResource(), wrapperArgv: [EVAL_NODE_PATH, secrets[2]] },
          ],
          secret: secrets[2],
        },
        {
          kind: "resources",
          value: [
            {
              ..._makeResource(),
              controlledEnv: {
                ..._makeResource().controlledEnv,
                HOME: `/run/m2/home/${secrets[9]}`,
              },
            },
          ],
          secret: secrets[9],
        },
        {
          kind: "attempt",
          value: {
            ..._makeAttempt("complete"),
            grade: {
              ..._makeAttempt("complete").grade,
              reasonCodes: [secrets[4]],
            },
          },
          secret: secrets[4],
        },
        {
          kind: "attempt",
          value: {
            ..._makeAttempt("complete"),
            campaignId: secrets[5],
          },
          secret: secrets[5],
        },
        {
          kind: "attempt",
          value: {
            ..._makeAttempt("complete"),
            grade: {
              ..._makeAttempt("complete").grade,
              nativeRunId: `smevals-${secrets[8]}`,
            },
          },
          secret: secrets[8],
        },
        {
          kind: "attempt",
          value: {
            ..._makeAttempt("complete"),
            execution: {
              ..._makeAttempt("complete").execution,
              [secrets[6]]: "oops",
            },
          },
          secret: secrets[6],
        },
        {
          kind: "summary",
          value: { ..._makeSummary(), runId: "run-secretkey5678" },
          secret: "secretkey5678",
        },
        {
          kind: "summary",
          value: { ..._makeSummary(), runId: secrets[1] },
          secret: secrets[1],
        },
        {
          kind: "summary",
          value: { ..._makeSummary(), runId: secrets[8] },
          secret: secrets[8],
        },
        {
          kind: "summary",
          value: { ..._makeSummary(), runId: secrets[9] },
          secret: secrets[9],
        },
        {
          kind: "summary",
          value: { ..._makeSummary(), runId: secrets[10] },
          secret: secrets[10],
        },
        {
          kind: "summary",
          value: { ..._makeSummary(), [secrets[6]]: true },
          secret: secrets[6],
        },
        {
          kind: "unknown-kind",
          value: { raw: secrets[3] },
          secret: secrets[3],
        },
      ];

      await cases.reduce(async (previous, testCase) => {
        await previous;
        const diagnostics = await _expectRejectMessage(
          saveEvidence({ out, kind: testCase.kind, value: testCase.value }),
        );
        expect(diagnostics).not.toContain(testCase.secret);
      }, Promise.resolve());

      // Direct leak scanner checks for embedded host paths, GitHub tokens, and isolated config dir.
      const embeddedLeaks = [
        "note /Users/alice/repo",
        "dir=/home/bob/work",
        "tmp=/private/tmp/leak",
        "var=/private/var/folders/xx/yy",
        "path=/tmp/leak.txt",
        "win C:\\Users\\alice\\key",
        "unc \\\\fileserver\\share\\a",
        "uri file:///etc/passwd",
        "token ghs_1234567890abcdef",
        "pat github_pat_11abcdef0123456789",
        "refresh ghr_abcdef123456",
        `leaked ${ISOLATED_TOKEN} component`,
      ];
      embeddedLeaks.forEach((payload) => {
        const doc = { field: payload };
        let message = "";
        try {
          assertNoLeakedBytes(doc, JSON.stringify(doc), { label: "scan" });
        } catch (error: unknown) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message).not.toBe("");
        expect(message).not.toContain(payload);
      });

      const savedFiles = await readdir(out);
      expect(savedFiles).toEqual([]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("enforces exact allowlisted paths and ordered argv templates for arms and calibration probes", async () => {
    const legacyManifest = JSON.parse(
      await readFile(
        join(REPO_ROOT, "birds", "magpie-legacy", "baseline.v1.json"),
        "utf8",
      ),
    ) as {
      common: { engine: { resolvedWorkspaceRelPath: string } };
      vcc: { resolvedWorkspaceRelPath: string };
    };
    expect(PINNED_PI_BIN_PATH).toBe(
      `${EVAL_WORKSPACE_ROOT}/${legacyManifest.common.engine.resolvedWorkspaceRelPath}`,
    );
    expect(PINNED_VCC_ENTRY_PATH).toBe(
      `${EVAL_WORKSPACE_ROOT}/${legacyManifest.vcc.resolvedWorkspaceRelPath}`,
    );

    // Normal arm-final launches for both arms succeed.
    expect(
      RESOURCE_SCHEMA.safeParse(
        _makeResource({
          arm: "bare-pi",
          calibrationLabel: "arm-final",
          calibrationStep: 0,
        }),
      ).success,
    ).toBe(true);
    expect(
      RESOURCE_SCHEMA.safeParse(
        _makeResource({
          arm: "magpie-legacy",
          calibrationLabel: "arm-final",
          calibrationStep: 8,
        }),
      ).success,
    ).toBe(true);

    // All 8 direct calibration probes (19..35 wrapperArgv tokens) succeed.
    const probeLabels = CALIBRATION_LABELS.filter((label) => {
      return label !== "arm-final";
    });
    probeLabels.forEach((label, step) => {
      const resource = _makeResource({
        arm: label === "bare" ? "bare-pi" : "magpie-legacy",
        calibrationLabel: label,
        calibrationStep: step,
        directProbe: true,
      });
      expect(resource.wrapperArgv.length).toBeGreaterThanOrEqual(19);
      expect(RESOURCE_SCHEMA.safeParse(resource).success, label).toBe(true);
    });

    // Reject arbitrary wildcards, .pi-isolated, duplicated/reordered flags, and mismatches.
    const baseLegacy = _makeResource({
      arm: "magpie-legacy",
      calibrationLabel: "arm-final",
      calibrationStep: 8,
    });
    const invalidResources: unknown[] = [
      // Unpinned wildcard path under /opt/m2/workspace/
      {
        ..._makeResource(),
        childArgv: [
          EVAL_NODE_PATH,
          `${EVAL_WORKSPACE_ROOT}/node_modules/.pnpm/pi/dist/bundle/cli.js`,
          ..._makeResource().childArgv.slice(2),
        ],
      },
      // Arbitrary path under /run/m2/home/
      {
        ..._makeResource(),
        wrapperArgv: [EVAL_NODE_PATH, `${EVAL_HOME_DIR}/arbitrary.ts`],
      },
      // .pi-isolated-<32hex> in path
      {
        ...baseLegacy,
        orderedResources: [
          {
            order: 1,
            kind: "extension",
            path: `${EVAL_HOME_DIR}/${ISOLATED_TOKEN}`,
            sha256: HEX_A,
          },
        ],
      },
      // Duplicated flag in childArgv
      {
        ..._makeResource(),
        childArgv: [..._makeResource().childArgv, "--offline"],
      },
      // Reordered flags (--theme placed before --append-system-prompt)
      (() => {
        const swapped = structuredClone(baseLegacy);
        const promptIndex = swapped.childArgv.indexOf("--append-system-prompt");
        const themeIndex = swapped.childArgv.indexOf("--theme");
        const promptPair = swapped.childArgv.slice(
          promptIndex,
          promptIndex + 2,
        );
        const themeGroup = swapped.childArgv.slice(themeIndex, themeIndex + 4);
        swapped.childArgv.splice(promptIndex, 6, ...themeGroup, ...promptPair);
        return swapped;
      })(),
      // Swapped extension order in childArgv
      (() => {
        const swapped = structuredClone(baseLegacy);
        const firstExt = swapped.childArgv[3];
        const secondExt = swapped.childArgv[5];
        if (firstExt !== undefined && secondExt !== undefined) {
          swapped.childArgv[3] = secondExt;
          swapped.childArgv[5] = firstExt;
        }
        return swapped;
      })(),
      // Mismatched wrapperArgv for bare-pi arm-final (using legacy wrapper)
      {
        ..._makeResource({ arm: "bare-pi", calibrationLabel: "arm-final" }),
        wrapperArgv: baseLegacy.wrapperArgv,
      },
      // Mismatched childArgv for calibrationLabel ("bare" with legacy childArgv)
      {
        ..._makeResource({
          arm: "bare-pi",
          calibrationLabel: "bare",
          directProbe: true,
        }),
        childArgv: baseLegacy.childArgv,
      },
      // Extra wrapper arg
      {
        ..._makeResource(),
        wrapperArgv: [..._makeResource().wrapperArgv, "--print"],
      },
    ];
    invalidResources.forEach((candidate, index) => {
      expect(
        RESOURCE_SCHEMA.safeParse(candidate).success,
        `invalid resource case ${index}`,
      ).toBe(false);
    });
  });

  it("round-trips complete, failed, and incomplete rows with 0700/0600 permissions", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-ok-")),
    );
    const out = join(sandbox, "campaign-out");
    const inputs = join(sandbox, "inputs");
    await mkdir(inputs, { mode: 0o700 });
    try {
      const campaign = _makeCampaign();
      const resources = [
        _makeResource({
          arm: "bare-pi",
          calibrationLabel: "arm-final",
          calibrationStep: 0,
        }),
        _makeResource({
          arm: "magpie-legacy",
          calibrationLabel: "arm-final",
          calibrationStep: 8,
        }),
      ];
      const complete = _makeAttempt("complete");
      const failed = _makeAttempt("failed");
      const incomplete = _makeAttempt("incomplete");
      const summary = _makeSummary();

      await saveEvidence({ out, kind: "campaign", value: campaign, inputs });
      await saveEvidence({ out, kind: "resources", value: resources, inputs });
      await saveEvidence({ out, kind: "attempt", value: complete, inputs });
      await saveEvidence({ out, kind: "attempt", value: failed, inputs });
      await saveEvidence({ out, kind: "attempt", value: incomplete, inputs });
      await saveEvidence({ out, kind: "summary", value: summary, inputs });

      expect((await lstat(out)).mode & 0o777).toBe(0o700);
      expect((await lstat(join(out, "campaign.json"))).mode & 0o777).toBe(
        0o600,
      );
      expect((await lstat(join(out, "resources.json"))).mode & 0o777).toBe(
        0o600,
      );
      expect((await lstat(join(out, "attempts.jsonl"))).mode & 0o777).toBe(
        0o600,
      );
      expect((await lstat(join(out, "summary.json"))).mode & 0o777).toBe(0o600);

      const rawCampaign = await readFile(join(out, "campaign.json"), "utf8");
      expect(rawCampaign).not.toContain(sandbox);
      expect(rawCampaign).not.toContain(homedir());

      const loaded = await readEvidence(out);
      expect(loaded).toEqual({
        campaign,
        resources,
        attempts: [complete, failed, incomplete],
      });
      expect(typeof loaded.attempts[0]?.grade.complete).toBe("boolean");
      expect(typeof loaded.attempts[0]?.grade.timedPass).toBe("boolean");
      expect(typeof loaded.attempts[0]?.grade.successAfterTimeout).toBe(
        "boolean",
      );

      // Re-validates on read and rejects tampered file without echoing secret.
      const tamperSecret = "tamper-secret-xyz";
      await writeFile(
        join(out, "attempts.jsonl"),
        `${JSON.stringify({ ...complete, extra: tamperSecret })}\n`,
        { mode: 0o600 },
      );
      const readErr = await _expectRejectMessage(readEvidence(out));
      expect(readErr).not.toContain(tamperSecret);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects repos, symlinks, overlaps, destructive scratch targets, cleans up on marker failure, and expands logical paths", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-paths-")),
    );
    const out = join(sandbox, "campaign");
    const inputs = join(sandbox, "inputs");
    const scratchParent = join(sandbox, "scratch-root");
    const linkOut = join(sandbox, "link-out");
    await Promise.all([
      mkdir(inputs, { mode: 0o700 }),
      mkdir(scratchParent, { mode: 0o700 }),
      symlink(join(sandbox, "target"), linkOut),
    ]);
    try {
      const campaign = _makeCampaign();
      await expect(
        saveEvidence({
          out: join(REPO_ROOT, ".tmp-evidence-denied"),
          kind: "campaign",
          value: campaign,
        }),
      ).rejects.toThrow();
      await expect(
        saveEvidence({ out: linkOut, kind: "campaign", value: campaign }),
      ).rejects.toThrow();
      await expect(
        saveEvidence({
          out: join(inputs, "nested"),
          kind: "campaign",
          value: campaign,
          inputs,
        }),
      ).rejects.toThrow();
      await expect(
        saveEvidence({
          out: sandbox,
          kind: "campaign",
          value: campaign,
          inputs,
        }),
      ).rejects.toThrow();
      await expect(
        saveEvidence({ out: "/", kind: "campaign", value: campaign }),
      ).rejects.toThrow();
      await expect(
        saveEvidence({ out: tmpdir(), kind: "campaign", value: campaign }),
      ).rejects.toThrow();

      // Marker creation failure removes the newly created empty scratch directory.
      const originalOpen = fsPromises.open;
      fsPromises.open = ((...args: Parameters<typeof originalOpen>) => {
        if (String(args[0]).includes(".magpie-owned-scratch")) {
          return Promise.reject(new Error("simulated marker write failure"));
        }
        return originalOpen(...args);
      }) as typeof originalOpen;
      syncBuiltinESMExports();
      try {
        await expect(
          createOwnedScratch({
            parentDir: scratchParent,
            runId: campaign.runId,
            out,
          }),
        ).rejects.toThrow("simulated marker write failure");
      } finally {
        fsPromises.open = originalOpen;
        syncBuiltinESMExports();
      }
      expect(await readdir(scratchParent)).toEqual([]);

      // Owned scratch lifecycle and safe cleanup.
      const scratchDir = await createOwnedScratch({
        parentDir: scratchParent,
        runId: campaign.runId,
        out,
      });
      expect((await lstat(scratchDir)).mode & 0o777).toBe(0o700);

      const expanded = await expandLogicalPath({
        logicalPath: "$INPUTS/tasks/constraints-scheduling",
        roots: { inputs, scratch: scratchDir, campaign: out },
      });
      expect(expanded).toBe(join(inputs, "tasks", "constraints-scheduling"));
      await expect(
        expandLogicalPath({
          logicalPath: "$INPUTS/../../etc/passwd",
          roots: { inputs, scratch: scratchDir, campaign: out },
        }),
      ).rejects.toThrow();
      expect(EVAL_CWD).toBe("/app");

      await expect(
        cleanupOwnedScratch({ scratchDir: "/", runId: campaign.runId, out }),
      ).rejects.toThrow();
      await expect(
        cleanupOwnedScratch({
          scratchDir: inputs,
          runId: campaign.runId,
          out,
        }),
      ).rejects.toThrow();
      await expect(
        cleanupOwnedScratch({ scratchDir, runId: "run-wrong999", out }),
      ).rejects.toThrow();

      await cleanupOwnedScratch({ scratchDir, runId: campaign.runId, out });
      await expect(lstat(scratchDir)).rejects.toThrow();

      // Post-creation verification rejects non-0700 or symlinked fresh destinations.
      const racedModeOut = join(sandbox, "raced-mode-out");
      const racedLinkTarget = join(sandbox, "raced-link-target");
      const racedLinkOut = join(sandbox, "raced-link-out");
      await mkdir(racedLinkTarget, { mode: 0o700 });
      const originalMkdir = fsPromises.mkdir;
      fsPromises.mkdir = (async (...args: Parameters<typeof originalMkdir>) => {
        const target = String(args[0]);
        if (target === racedModeOut) {
          await originalMkdir(racedModeOut, { mode: 0o755 });
          return racedModeOut;
        }
        if (target === racedLinkOut) {
          await symlink(racedLinkTarget, racedLinkOut);
          return racedLinkOut;
        }
        return originalMkdir(...args);
      }) as typeof originalMkdir;
      syncBuiltinESMExports();
      try {
        await expect(
          saveEvidence({
            out: racedModeOut,
            kind: "campaign",
            value: campaign,
          }),
        ).rejects.toThrow();
        await expect(
          saveEvidence({
            out: racedLinkOut,
            kind: "campaign",
            value: campaign,
          }),
        ).rejects.toThrow();
      } finally {
        fsPromises.mkdir = originalMkdir;
        syncBuiltinESMExports();
      }
      expect(await readdir(racedModeOut)).toEqual([]);
      expect(await readdir(racedLinkTarget)).toEqual([]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("N8: keeps evals/magpie/evidence.v1.json Attempt and Execution inventories synchronized with schemas", async () => {
    const manifest = JSON.parse(
      await readFile(
        join(REPO_ROOT, "evals", "magpie", "evidence.v1.json"),
        "utf8",
      ),
    ) as {
      recordSchemas: {
        Attempt: string[];
        Execution: string[];
      };
    };
    expect(manifest.recordSchemas.Execution).toContain("lastObservedPhase");
    expect(manifest.recordSchemas.Attempt).toContain("reservedAtUtc");
    expect(new Set(manifest.recordSchemas.Execution)).toEqual(
      new Set(Object.keys(EXECUTION_SCHEMA.shape)),
    );
    expect(new Set(manifest.recordSchemas.Attempt)).toEqual(
      new Set(Object.keys(ATTEMPT_SCHEMA.shape)),
    );
  });
});
