import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../barePi/barePi.ts";
import {
  computeCampaignCleanInputHashes,
  computeCampaignSourceHashes,
} from "../campaign/recovery.ts";
import { parseEvalArgs, parseEvalEnv, runEval } from "../cli/cli.ts";
import { readEvidence, saveEvidence } from "../evidence/evidence.ts";
import {
  CALIBRATION_PROBE_LABELS,
  RESOURCE_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  CalibrationProbeLabel,
  Campaign,
  ObservedCount,
} from "../evidence/schemas.ts";
import { probeLaunch } from "../launchProbe/launchProbe.ts";
import {
  buildCalibrationManifest,
  buildPairedOverheadInputs,
  calibrate,
  CALIBRATION_NEUTRAL_INPUT,
  computeCalibrationId,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  loadCalibrationManifest,
  reconcileCalibrationSeries,
  runLiveL2Controls,
  verifyL2Controls,
  verifyPersistedCalibration,
} from "./calibration.ts";
import { verifyObserveLogLocalRoutes } from "./l2Controls.ts";
import type {
  CalibrationProbeObservation,
  L2ControlVerification,
} from "./calibration.ts";
import { measureInitial } from "../meter/meter.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const DIG_A = `sha256:${HEX_A}`;
const DIG_B = `sha256:${HEX_B}`;

/** Runs `probeLaunch` for one arm and returns its canonicalized first chat body. */
async function _captureCanonicalArmRequest(options: {
  arm: "bare-pi" | "magpie-legacy";
  cwd: string;
  home: string;
}): Promise<Record<string, unknown>> {
  const { arm, cwd, home } = options;
  const entry =
    arm === "bare-pi"
      ? join(REPO_ROOT, "scripts", "magpie-eval", "barePi", "main.ts")
      : join(REPO_ROOT, "birds", "magpie-legacy", "src", "main.ts");
  const args = arm === "bare-pi" ? [] : ["--mode", "json", "--print"];
  const baseEnv = buildSterileArmEnv({ arm, home });
  const env = { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] };
  const probe = await probeLaunch({
    entry,
    args,
    cwd,
    env,
    input: CALIBRATION_NEUTRAL_INPUT,
    birdHome: home,
    home,
    fakeOllama: true,
  });
  expect(probe.exitCode, `${arm} stderr: ${probe.stderr}`).toBe(0);
  const chat = probe.requests.find((req) => {
    return req.method === "POST" && req.url === "/v1/chat/completions";
  });
  expect(chat).toBeDefined();
  const packageDir = probe.childEnv["PI_PACKAGE_DIR"] ?? "";
  const cloned = structuredClone(chat?.body) as Record<string, unknown>;
  const messages = cloned["messages"] as Array<{
    role: string;
    content: unknown;
  }>;
  if (messages[0] !== undefined && typeof messages[0].content === "string") {
    messages[0].content = messages[0].content
      .replaceAll(packageDir, CANONICAL_PACKAGE_DIR)
      .replaceAll(cwd, EVAL_CWD);
  }
  return cloned;
}

/** Builds a valid campaign manifest matching `commonId` for persistence tests. */
function _makeCampaign(commonId: string): Campaign {
  return {
    schemaVersion: 1,
    runId: "run-cal2026a",
    revision: "1".repeat(40),
    cleanInputHashes: {
      bareManifest: HEX_A,
      legacyManifest: HEX_B,
      comparisonManifest: HEX_A,
      bareGolden: HEX_A,
      legacyGolden: HEX_B,
      fixturesManifest: HEX_A,
      outerTasksManifest: HEX_B,
      scheduleManifest: HEX_A,
      evidenceManifest: HEX_B,
      tooling: HEX_A,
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
      model: EXPECTED_MODEL_DIGEST,
    },
    configuredContext: EXPECTED_ACTIVE_CONTEXT,
    activeContext: { status: "unknown", reason: "unobserved" },
    outputLimit: 32768,
    contractId: commonId,
    scheduleId:
      "e5836c21f04c913984b43bdbadac03529bbbcbe6c9848af5c3a1a258c710802c",
    calibrationId: { status: "pending" },
    gates: {
      L1: "passed",
      L2: "pending",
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

/** Builds a valid L2 control verification payload. */
function _validL2Controls(): L2ControlVerification {
  return {
    modelDigest: EXPECTED_MODEL_DIGEST,
    activeContext: EXPECTED_ACTIVE_CONTEXT,
    localRoutesOnly: true,
    bareEditToolCall: { editEvents: 1, callStarts: 1 },
    legacyEditToolCall: { editEvents: 1, callStarts: 2 },
    legacyRecallVerified: true,
    legacySessionOnDisk: true,
  };
}

describe("ordered prompt and tool overhead calibration", () => {
  let probeRoot = "";
  let bareReq: Record<string, unknown> = {};
  let legacyReq: Record<string, unknown> = {};
  let vccOnlyReq: Record<string, unknown> = {};

  beforeAll(async () => {
    probeRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-calibration-")),
    );
    const cwd = join(probeRoot, "app");
    await mkdir(cwd, { recursive: true });
    bareReq = await _captureCanonicalArmRequest({
      arm: "bare-pi",
      cwd,
      home: join(probeRoot, "bare-home"),
    });
    legacyReq = await _captureCanonicalArmRequest({
      arm: "magpie-legacy",
      cwd,
      home: join(probeRoot, "legacy-home"),
    });
    // Build step-6 VCC-without-addendum request by stripping <addendum> from legacy.
    vccOnlyReq = structuredClone(legacyReq);
    const msgs = vccOnlyReq["messages"] as Array<{ content: string }>;
    msgs[0]!.content = msgs[0]!.content.replace(
      /\n\n<addendum>\n[\s\S]*?\n<\/addendum>/,
      "",
    );
  }, 45_000);

  afterAll(async () => {
    if (probeRoot !== "") {
      await rm(probeRoot, { recursive: true, force: true });
    }
  });

  /** Builds a complete 8-step + unmodified-legacy observation map for a token series. */
  function _buildObservations(tokenCounts: readonly number[]): {
    steps: CalibrationProbeObservation[];
    unmodifiedLegacy: CalibrationProbeObservation;
  } {
    const bodyFor = (label: CalibrationProbeLabel): Buffer => {
      if (label === "vcc") {
        return Buffer.from(JSON.stringify(vccOnlyReq), "utf8");
      }
      if (label === "addendum") {
        return Buffer.from(JSON.stringify(legacyReq), "utf8");
      }
      return Buffer.from(JSON.stringify(bareReq), "utf8");
    };
    const steps: CalibrationProbeObservation[] = CALIBRATION_PROBE_LABELS.map(
      (label, index) => {
        return {
          label,
          body: bodyFor(label),
          firstPromptTokens: {
            status: "observed",
            value: tokenCounts[index]!,
          } satisfies ObservedCount,
        };
      },
    );
    return {
      steps,
      unmodifiedLegacy: {
        label: "unmodified-legacy",
        body: Buffer.from(JSON.stringify(legacyReq), "utf8"),
        firstPromptTokens: {
          status: "observed",
          value: tokenCounts[7]!,
        },
      },
    };
  }

  it("reconciles signed increments with unmodified legacy", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const rebuilt = await buildCalibrationManifest(REPO_ROOT);
    expect(manifest).toEqual(rebuilt);
    expect(manifest.steps).toHaveLength(8);
    expect(
      manifest.steps.map((step) => {
        return step.label;
      }),
    ).toEqual([...CALIBRATION_PROBE_LABELS]);

    const tokenCounts = [20, 20, 20, 21, 20, 21, 25, 30];
    const obs = _buildObservations(tokenCounts);

    const outDir = join(probeRoot, "campaign-out");
    await saveEvidence({
      out: outDir,
      kind: "campaign",
      value: _makeCampaign(manifest.commonId),
    });

    const resources = await calibrate(outDir, {
      root: REPO_ROOT,
      lockPath: join(probeRoot, "cal-series.lock"),
      l2Controls: _validL2Controls(),
      runProbe: async (probe) => {
        if (probe.label === "unmodified-legacy") {
          return obs.unmodifiedLegacy;
        }
        const match = obs.steps.find((item) => {
          return item.label === probe.label;
        });
        expect(match).toBeDefined();
        return match!;
      },
    });

    expect(resources).toHaveLength(8);
    resources.forEach((resource) => {
      expect(() => {
        RESOURCE_SCHEMA.parse(resource);
      }).not.toThrow();
    });

    const deltas = resources.slice(1).map((resource) => {
      expect(resource.signedCalibrationDeltas.serverTokens.status).toBe(
        "observed",
      );
      return resource.signedCalibrationDeltas.serverTokens.status === "observed"
        ? resource.signedCalibrationDeltas.serverTokens.value
        : Number.NaN;
    });
    const sum = deltas.reduce((acc, delta) => {
      return acc + delta;
    }, 0);
    expect(deltas).toEqual([0, 0, 1, -1, 1, 4, 5]);
    expect(sum).toBe(10);

    // Scored overhead keeps task bytes distinct from calibration step bytes.
    const scoredReq = structuredClone(legacyReq);
    (scoredReq["messages"] as Array<{ content: unknown }>)[1]!.content =
      "Fix src/filter.js to include both endpoints.";
    const scoredInitial = measureInitial(
      Buffer.from(JSON.stringify(scoredReq), "utf8"),
      { arm: "magpie-legacy" },
    );
    const pairedOverhead = buildPairedOverheadInputs({
      initial: scoredInitial,
      firstPromptTokens: { status: "observed", value: 42 },
      calibrationResources: resources,
      arm: "magpie-legacy",
    });
    expect(pairedOverhead.calibrationStepBytes).toEqual({
      status: "observed",
      value: resources[7]!.resourceByteCounts.totalBytes,
    });
    expect(pairedOverhead.taskBytes).toBe(
      Buffer.byteLength("Fix src/filter.js to include both endpoints.", "utf8"),
    );
    expect(pairedOverhead.firstPromptTokens).toEqual({
      status: "observed",
      value: 42,
    });

    // Persisted cleanly to out with no scored attempts created.
    const persisted = await readEvidence(outDir);
    expect(persisted.resources).toEqual(resources);
    expect(persisted.attempts).toEqual([]);
    expect(persisted.campaign.gates.L2).toBe("passed");
    expect(persisted.campaign.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);
    expect(typeof persisted.campaign.calibrationId).toBe("string");

    // 1. Fail on mismatched final hash vs unmodified legacy.
    const mutatedUnmodified = structuredClone(legacyReq);
    (mutatedUnmodified["messages"] as Array<{ content: string }>)[0]!.content +=
      "\ndrift";
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: obs.steps,
        unmodifiedLegacy: {
          ...obs.unmodifiedLegacy,
          body: Buffer.from(JSON.stringify(mutatedUnmodified), "utf8"),
        },
        root: REPO_ROOT,
      });
    }).toThrow();

    // 2. Fail on mismatched request parameters (temperature added).
    const mutatedParams = structuredClone(bareReq);
    mutatedParams["temperature"] = 0.5;
    const badParamSteps = obs.steps.map((step, index) => {
      return index === 1
        ? { ...step, body: Buffer.from(JSON.stringify(mutatedParams), "utf8") }
        : step;
    });
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: badParamSteps,
        unmodifiedLegacy: obs.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    // 3. Fail on changed task bytes.
    const changedTask = structuredClone(bareReq);
    (changedTask["messages"] as Array<{ content: unknown }>)[1]!.content =
      "Reply with YES PLEASE.";
    const badTaskSteps = obs.steps.map((step, index) => {
      return index === 2
        ? { ...step, body: Buffer.from(JSON.stringify(changedTask), "utf8") }
        : step;
    });
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: badTaskSteps,
        unmodifiedLegacy: obs.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    // 4. Fail on absent server token counter.
    const absentCounterSteps = obs.steps.map((step, index) => {
      return index === 4
        ? {
            ...step,
            firstPromptTokens: {
              status: "unknown" as const,
              reason: "provider_omitted" as const,
            },
          }
        : step;
    });
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: absentCounterSteps,
        unmodifiedLegacy: obs.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    // 5. Fail on swapped resources (order swap between theme and branding).
    const swappedSteps = [...obs.steps];
    const brandingStep = swappedSteps[1]!;
    swappedSteps[1] = swappedSteps[2]!;
    swappedSteps[2] = brandingStep;
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: swappedSteps,
        unmodifiedLegacy: obs.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    // 6. Fail on swapped step 5 (loop-guard, 4 stock tools) and step 6 (vcc, 5 tools) payloads even with matching labels.
    const swapped56 = obs.steps.map((step, index) => {
      if (index === 5) {
        return {
          ...step,
          body: Buffer.from(JSON.stringify(vccOnlyReq), "utf8"),
        };
      }
      if (index === 6) {
        return { ...step, body: Buffer.from(JSON.stringify(bareReq), "utf8") };
      }
      return step;
    });
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: swapped56,
        unmodifiedLegacy: obs.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();

    // 7. Fail on same-length (14-byte) mutated neutral prompt ("Reply with NO." vs "Reply with OK.").
    const sameLenMutated = structuredClone(bareReq);
    (sameLenMutated["messages"] as Array<{ content: unknown }>)[1]!.content =
      "Reply with NO.";
    const badPromptSteps = obs.steps.map((step, index) => {
      return index === 1
        ? { ...step, body: Buffer.from(JSON.stringify(sameLenMutated), "utf8") }
        : step;
    });
    expect(() => {
      reconcileCalibrationSeries({
        manifest,
        steps: badPromptSteps,
        unmodifiedLegacy: obs.unmodifiedLegacy,
        root: REPO_ROOT,
      });
    }).toThrow();
  }, 30_000);

  it("wires default calibrate(out) probe runner through startRelay and createMeter", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const tokenCounts = [20, 99, 20, 20, 21, 20, 21, 25, 30, 30];
    let upstreamIdx = 0;
    const upstream: Server = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        req.resume();
        req.on("end", () => {
          if (req.url === "/api/tags") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                models: [{ name: "inkling-2-mini-128k:latest" }],
              }),
            );
            return;
          }
          const promptTokens = tokenCounts[upstreamIdx++] ?? 30;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: {"choices":[],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":1}}\n\ndata: [DONE]\n\n`,
          );
        });
      },
    );
    await new Promise<void>((resolvePromise) => {
      upstream.listen(0, "127.0.0.1", () => {
        resolvePromise();
      });
    });
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const defaultOut = join(probeRoot, "campaign-default-runner");
    await saveEvidence({
      out: defaultOut,
      kind: "campaign",
      value: _makeCampaign(manifest.commonId),
    });

    try {
      const resources = await calibrate(defaultOut, {
        root: REPO_ROOT,
        lockPath: join(probeRoot, "cal-default-runner.lock"),
        upstream: new URL(`http://127.0.0.1:${addr.port}`),
        l2Controls: _validL2Controls(),
        execProbe: async ({ probe, relayUrl }) => {
          const bodyObj =
            probe.label === "vcc"
              ? vccOnlyReq
              : probe.label === "addendum" ||
                  probe.label === "unmodified-legacy"
                ? legacyReq
                : bareReq;
          const res = await fetch(`${relayUrl.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(bodyObj),
          });
          expect(res.status).toBe(200);
          await res.text();
          // Emit a follow-up turn on step 0 to verify capturedBody preserves ONLY the initial request.
          if (probe.label === "bare") {
            const followUp = await fetch(
              `${relayUrl.origin}/v1/chat/completions`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  model: "inkling-2-mini-128k",
                  stream: true,
                  stream_options: { include_usage: true },
                  store: false,
                  max_tokens: 4096,
                  messages: [
                    {
                      role: "user",
                      content:
                        "Follow-up prompt must not overwrite initial body.",
                    },
                  ],
                }),
              },
            );
            expect(followUp.status).toBe(200);
            await followUp.text();
          }
          return {
            exitCode: 0,
            stdoutLines: [
              JSON.stringify({ type: "agent_start" }),
              JSON.stringify({ type: "turn_start" }),
              JSON.stringify({ type: "agent_settled", aborted: false }),
            ],
          };
        },
      });
      expect(resources).toHaveLength(8);
      expect(upstreamIdx).toBe(10);
      const deltas = resources.slice(1).map((r) => {
        return r.signedCalibrationDeltas.serverTokens.status === "observed"
          ? r.signedCalibrationDeltas.serverTokens.value
          : -999;
      });
      expect(deltas).toEqual([0, 0, 1, -1, 1, 4, 5]);

      // Failing relay startup must not leak temporary magpie-cal-probe-* directories.
      const beforeProbeDirs = new Set(
        (await readdir(tmpdir())).filter((entry) => {
          return entry.startsWith("magpie-cal-probe-");
        }),
      );
      await expect(
        calibrate(defaultOut, {
          root: REPO_ROOT,
          lockPath: join(probeRoot, "cal-default-runner-fail.lock"),
          upstream: new URL("http://8.8.8.8:11434"),
          l2Controls: _validL2Controls(),
        }),
      ).rejects.toThrow(/non-local/i);
      const leakedProbeDirs = (await readdir(tmpdir())).filter((entry) => {
        return (
          entry.startsWith("magpie-cal-probe-") && !beforeProbeDirs.has(entry)
        );
      });
      expect(leakedProbeDirs).toEqual([]);
    } finally {
      await new Promise<void>((resolvePromise) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolvePromise();
        });
      });
    }
  }, 30_000);

  it("runs real default calibrate(out) end-to-end against local fake Ollama without stubbing execProbe", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const tokenCounts = [20, 20, 20, 21, 20, 21, 25, 30, 30];
    let chatIndex = 0;
    let tagsHits = 0;
    const rawChatBodies: string[] = [];
    const upstream: Server = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (req.url === "/api/tags") {
            tagsHits += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                models: [
                  {
                    name: "inkling-2-mini-128k:latest",
                    model: "inkling-2-mini-128k:latest",
                  },
                ],
              }),
            );
            return;
          }
          rawChatBodies.push(Buffer.concat(chunks).toString("utf8"));
          const promptTokens = tokenCounts[chatIndex++] ?? 30;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            [
              'data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n',
              'data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
              `data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":1,"total_tokens":${promptTokens + 1}}}\n\n`,
              "data: [DONE]\n\n",
            ].join(""),
          );
        });
      },
    );
    await new Promise<void>((resolvePromise) => {
      upstream.listen(0, "127.0.0.1", () => {
        resolvePromise();
      });
    });
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const realOut = join(probeRoot, "campaign-real-default");
    await saveEvidence({
      out: realOut,
      kind: "campaign",
      value: _makeCampaign(manifest.commonId),
    });

    try {
      const resources = await calibrate(realOut, {
        root: REPO_ROOT,
        lockPath: join(probeRoot, "cal-real-e2e.lock"),
        upstream: new URL(`http://127.0.0.1:${addr.port}`),
        l2Controls: _validL2Controls(),
      });
      expect(resources).toHaveLength(8);
      expect(chatIndex).toBe(9);
      // Every probe in a series must use byte-identical cwd and packageDir so
      // real BPE tokenizers produce zero random suffix drift between steps and unmodified B.
      expect(rawChatBodies).toHaveLength(9);
      const cwdBlocks = rawChatBodies.map((body) => {
        const parsed = JSON.parse(body) as {
          messages: Array<{
            role: string;
            content: string | Array<{ text?: string }>;
          }>;
        };
        const rawContent = parsed.messages[0]?.content;
        const sys =
          typeof rawContent === "string"
            ? rawContent
            : Array.isArray(rawContent)
              ? rawContent
                  .map((part) => {
                    return part.text ?? "";
                  })
                  .join("")
              : "";
        return /<cwd>\n[\s\S]*?\n<\/cwd>/.exec(sys)?.[0] ?? "";
      });
      expect(cwdBlocks[0]).toMatch(/<cwd>\n[\s\S]*\/app\n<\/cwd>/);
      expect(new Set(cwdBlocks).size).toBe(1);
      expect(rawChatBodies[7]).toBe(rawChatBodies[8]);
      // Unmodified birds/magpie-legacy/src/main.ts performs the M1 /api/tags readiness check!
      expect(tagsHits).toBeGreaterThanOrEqual(1);
      const deltas = resources.slice(1).map((r) => {
        return r.signedCalibrationDeltas.serverTokens.status === "observed"
          ? r.signedCalibrationDeltas.serverTokens.value
          : -999;
      });
      expect(deltas).toEqual([0, 0, 1, -1, 1, 4, 5]);
      const persisted = await readEvidence(realOut);
      expect(persisted.resources).toEqual(resources);
      expect(persisted.campaign.gates.L2).toBe("passed");
    } finally {
      await new Promise<void>((resolvePromise) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolvePromise();
        });
      });
    }
  }, 60_000);

  it("validates L2 controls including digest, active context, edits, and disk session recall", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const valid = _validL2Controls();
    expect(() => {
      verifyL2Controls(valid, manifest);
    }).not.toThrow();

    expect(() => {
      verifyL2Controls({ ...valid, modelDigest: DIG_A }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, activeContext: 32768 }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, localRoutesOnly: false }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls(
        { ...valid, bareEditToolCall: { editEvents: 0, callStarts: 1 } },
        manifest,
      );
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, legacyRecallVerified: false }, manifest);
    }).toThrow();
    expect(() => {
      verifyL2Controls({ ...valid, legacySessionOnDisk: false }, manifest);
    }).toThrow();
  });

  it("executes live L2 controls end-to-end against local Ollama with real edit and on-disk vcc_recall", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    let psContextLength: number = EXPECTED_ACTIVE_CONTEXT;
    let chatRequestCount = 0;
    const upstream = createServer(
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
                    digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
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
                    digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
                    context_length: psContextLength,
                  },
                ],
              }),
            );
            return;
          }
          chatRequestCount += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content?: unknown }>;
            tools?: Array<{ function?: { name?: string } }>;
          };
          const hasVcc = (body.tools ?? []).some((tool) => {
            return tool.function?.name === "vcc_recall";
          });
          const toolResults = body.messages.filter((msg) => {
            return msg.role === "tool";
          }).length;

          const sendSse = (
            delta: Record<string, unknown>,
            finishReason: string,
            promptTokens: number,
            completionTokens: number,
          ): void => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage: {
                  prompt_tokens: promptTokens,
                  completion_tokens: completionTokens,
                },
              })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          };

          if (toolResults === 0) {
            sendSse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_edit_1",
                    type: "function",
                    function: {
                      name: "edit",
                      arguments: JSON.stringify({
                        path: "note.txt",
                        edits: [
                          { oldText: "STATUS=PENDING", newText: "STATUS=DONE" },
                        ],
                      }),
                    },
                  },
                ],
              },
              "tool_calls",
              40,
              15,
            );
            return;
          }
          if (hasVcc && toolResults === 1) {
            sendSse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_recall_1",
                    type: "function",
                    function: {
                      name: "vcc_recall",
                      arguments: JSON.stringify({ mode: "touched" }),
                    },
                  },
                ],
              },
              "tool_calls",
              55,
              12,
            );
            return;
          }
          sendSse({ role: "assistant", content: "OK" }, "stop", 70, 4);
        });
      },
    );
    await new Promise<void>((resolvePromise) => {
      upstream.listen(0, "127.0.0.1", () => {
        resolvePromise();
      });
    });
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    try {
      const observed = await runLiveL2Controls({
        root: REPO_ROOT,
        upstream: new URL(`http://127.0.0.1:${addr.port}`),
        path: process.env["PATH"],
      });
      expect(observed.localRoutesOnly).toBe(true);
      expect(observed.modelDigest).toBe(EXPECTED_MODEL_DIGEST);
      expect(observed.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);
      expect(observed.bareEditToolCall.editEvents).toBeGreaterThanOrEqual(1);
      expect(observed.bareEditToolCall.callStarts).toBeGreaterThanOrEqual(1);
      expect(observed.legacyEditToolCall.editEvents).toBeGreaterThanOrEqual(1);
      expect(observed.legacyEditToolCall.callStarts).toBeGreaterThanOrEqual(2);
      expect(observed.legacySessionOnDisk).toBe(true);
      expect(observed.legacyRecallVerified).toBe(true);
      expect(() => {
        verifyL2Controls(observed, manifest);
      }).not.toThrow();

      // Wrong activeContext fails pre-check BEFORE sending any live chat requests!
      const chatBeforeBadCtx = chatRequestCount;
      psContextLength = 32768;
      await expect(
        runLiveL2Controls({
          root: REPO_ROOT,
          upstream: new URL(`http://127.0.0.1:${addr.port}`),
          path: process.env["PATH"],
        }),
      ).rejects.toThrow(/active context/i);
      expect(chatRequestCount).toBe(chatBeforeBadCtx);
    } finally {
      await new Promise<void>((resolvePromise) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolvePromise();
        });
      });
    }
  }, 60_000);

  it("allows cold Ollama (/api/ps initially empty) before probes and enforces post-probe /api/ps digest and 131072 context", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    let isLoaded = false;
    let tagsDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
    let psDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
    let psContextLength: number = EXPECTED_ACTIVE_CONTEXT;
    let stayColdAfterChat = false;
    let coldPsChecksBeforeChat = 0;
    let chatRequestCount = 0;

    const upstream = createServer(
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
                    digest: tagsDigest,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === "/api/ps") {
            if (!isLoaded && chatRequestCount === 0) {
              coldPsChecksBeforeChat += 1;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                models: isLoaded
                  ? [
                      {
                        name: "inkling-2-mini-128k:latest",
                        digest: psDigest,
                        context_length: psContextLength,
                      },
                    ]
                  : [],
              }),
            );
            return;
          }
          chatRequestCount += 1;
          if (!stayColdAfterChat) {
            isLoaded = true;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content?: unknown }>;
            tools?: Array<{ function?: { name?: string } }>;
          };
          const userMsg = JSON.stringify(body.messages[1]?.content ?? "");
          const hasVcc = (body.tools ?? []).some((tool) => {
            return tool.function?.name === "vcc_recall";
          });
          const toolResults = body.messages.filter((msg) => {
            return msg.role === "tool";
          }).length;
          const sendSse = (
            delta: Record<string, unknown>,
            finishReason: string,
            promptTokens: number,
            completionTokens: number,
          ): void => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage: {
                  prompt_tokens: promptTokens,
                  completion_tokens: completionTokens,
                },
              })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          };
          if (!userMsg.includes("note.txt")) {
            const sysMsg = JSON.stringify(body.messages[0]?.content ?? "");
            const promptTokens = hasVcc
              ? sysMsg.includes("<addendum>")
                ? 30
                : 25
              : 20;
            sendSse(
              { role: "assistant", content: "OK" },
              "stop",
              promptTokens,
              1,
            );
            return;
          }
          if (toolResults === 0) {
            sendSse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_edit_cold",
                    type: "function",
                    function: {
                      name: "edit",
                      arguments: JSON.stringify({
                        path: "note.txt",
                        edits: [
                          { oldText: "STATUS=PENDING", newText: "STATUS=DONE" },
                        ],
                      }),
                    },
                  },
                ],
              },
              "tool_calls",
              40,
              15,
            );
            return;
          }
          if (hasVcc && toolResults === 1) {
            sendSse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_recall_cold",
                    type: "function",
                    function: {
                      name: "vcc_recall",
                      arguments: JSON.stringify({ mode: "touched" }),
                    },
                  },
                ],
              },
              "tool_calls",
              55,
              12,
            );
            return;
          }
          sendSse({ role: "assistant", content: "OK" }, "stop", 70, 4);
        });
      },
    );
    await new Promise<void>((resolvePromise) => {
      upstream.listen(0, "127.0.0.1", () => {
        resolvePromise();
      });
    });
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const upstreamUrl = new URL(`http://127.0.0.1:${addr.port}`);
    try {
      // 1. Cold Ollama (/api/ps = []) with matching /api/tags digest loads on probe and passes.
      const observed = await runLiveL2Controls({
        root: REPO_ROOT,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      });
      expect(coldPsChecksBeforeChat).toBeGreaterThanOrEqual(1);
      expect(isLoaded).toBe(true);
      expect(observed.modelDigest).toBe(EXPECTED_MODEL_DIGEST);
      expect(observed.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);
      expect(() => {
        verifyL2Controls(observed, manifest);
      }).not.toThrow();

      // 2. Cold Ollama with mismatched /api/tags digest fails EARLY with zero chat calls.
      isLoaded = false;
      tagsDigest = "f".repeat(64);
      const chatsBeforeBadTags = chatRequestCount;
      await expect(
        runLiveL2Controls({
          root: REPO_ROOT,
          upstream: upstreamUrl,
          path: process.env["PATH"],
        }),
      ).rejects.toThrow(/digest/i);
      expect(chatRequestCount).toBe(chatsBeforeBadTags);
      tagsDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);

      // 3. Cold Ollama that loads with wrong active context (32768) rejects AFTER probes.
      isLoaded = false;
      psContextLength = 32768;
      await expect(
        runLiveL2Controls({
          root: REPO_ROOT,
          upstream: upstreamUrl,
          path: process.env["PATH"],
        }),
      ).rejects.toThrow(/active context/i);
      psContextLength = EXPECTED_ACTIVE_CONTEXT;

      // 4. Cold Ollama that loads with mismatched /api/ps digest rejects AFTER probes.
      isLoaded = false;
      psDigest = "e".repeat(64);
      await expect(
        runLiveL2Controls({
          root: REPO_ROOT,
          upstream: upstreamUrl,
          path: process.env["PATH"],
        }),
      ).rejects.toThrow(/digest/i);
      psDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);

      // 5. Cold Ollama that remains unloaded (/api/ps = []) after probes rejects.
      isLoaded = false;
      stayColdAfterChat = true;
      await expect(
        runLiveL2Controls({
          root: REPO_ROOT,
          upstream: upstreamUrl,
          path: process.env["PATH"],
        }),
      ).rejects.toThrow(/not loaded|\/api\/ps/i);

      // 6. Full production `runEval(["calibrate", ...])` path succeeds on cold Ollama
      //    (/api/ps initially [] -> loads with 131072 during probes) and rejects
      //    mismatched post-calibration context without promoting gates.L2.
      stayColdAfterChat = false;
      isLoaded = false;
      psContextLength = EXPECTED_ACTIVE_CONTEXT;
      psDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
      tagsDigest = EXPECTED_MODEL_DIGEST.slice("sha256:".length);
      coldPsChecksBeforeChat = 0;
      chatRequestCount = 0;
      const [cleanInputHashes, sourceHashes] = await Promise.all([
        computeCampaignCleanInputHashes(REPO_ROOT),
        computeCampaignSourceHashes(REPO_ROOT),
      ]);
      const baseCampaign = {
        ..._makeCampaign(manifest.commonId),
        cleanInputHashes,
        sourceHashes,
      };
      const coldCliOut = join(probeRoot, "campaign-cli-cold-ok");
      await saveEvidence({
        out: coldCliOut,
        kind: "campaign",
        value: baseCampaign,
      });
      const coldEnv = parseEvalEnv({
        MAGPIE_OLLAMA_UPSTREAM: upstreamUrl.origin,
        PATH: process.env["PATH"],
      });
      const cliOkStderr: string[] = [];
      const cliOkCode = await runEval(
        parseEvalArgs(["calibrate", "--out", coldCliOut]),
        {
          repoRoot: REPO_ROOT,
          lockPath: join(probeRoot, "cal-cold-ok.lock"),
          env: coldEnv,
          isInteractive: false,
          verifyRepoBaseline: async () => {
            return { commonId: manifest.commonId };
          },
          writeStdout: () => {},
          writeStderr: (text) => {
            cliOkStderr.push(text);
          },
        },
      );
      expect(cliOkCode, cliOkStderr.join("")).toBe(0);
      expect(coldPsChecksBeforeChat).toBeGreaterThanOrEqual(1);
      expect(isLoaded).toBe(true);
      const afterCliOk = await readEvidence(coldCliOut);
      expect(afterCliOk.campaign.gates.L2).toBe("passed");
      expect(afterCliOk.campaign.activeContext).toBe(EXPECTED_ACTIVE_CONTEXT);

      // Mismatched post-calibration context fails without promoting gates.L2.
      const coldCliBadOut = join(probeRoot, "campaign-cli-cold-bad");
      await saveEvidence({
        out: coldCliBadOut,
        kind: "campaign",
        value: baseCampaign,
      });
      isLoaded = false;
      psContextLength = 32768;
      const cliBadStderr: string[] = [];
      const cliBadCode = await runEval(
        parseEvalArgs(["calibrate", "--out", coldCliBadOut]),
        {
          repoRoot: REPO_ROOT,
          lockPath: join(probeRoot, "cal-cold-bad.lock"),
          env: coldEnv,
          isInteractive: false,
          verifyRepoBaseline: async () => {
            return { commonId: manifest.commonId };
          },
          writeStdout: () => {},
          writeStderr: (text) => {
            cliBadStderr.push(text);
          },
        },
      );
      expect(cliBadCode).toBe(1);
      expect(cliBadStderr.join("")).toMatch(/active context/i);
      expect((await readEvidence(coldCliBadOut)).campaign.gates.L2).toBe(
        "pending",
      );
    } finally {
      await new Promise<void>((resolvePromise) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolvePromise();
        });
      });
    }
  }, 120_000);

  it("detects blocked outbound connections, enforces child exit/timeout/stdout caps, and runs collectL2Controls after calibration probes", async () => {
    // 1. Direct observe.jsonl route verification checks.
    expect(
      verifyObserveLogLocalRoutes(
        [
          JSON.stringify({ kind: "ready", argv: ["node"] }),
          JSON.stringify({
            kind: "connection",
            op: "fetch",
            blocked: false,
            redirectedToFake: true,
          }),
        ].join("\n"),
      ),
    ).toBe(true);
    expect(
      verifyObserveLogLocalRoutes(
        [
          JSON.stringify({ kind: "ready", argv: ["node"] }),
          JSON.stringify({
            kind: "connection",
            op: "fetch",
            blocked: true,
            redirectedToFake: false,
          }),
        ].join("\n"),
      ),
    ).toBe(false);
    expect(
      verifyObserveLogLocalRoutes(
        JSON.stringify({ kind: "connection", blocked: false }),
      ),
    ).toBe(false);
    expect(verifyObserveLogLocalRoutes("{not-json")).toBe(false);

    // 2. End-to-end negative L2 controls with isolated fakeRoot.
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const fakeRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-l2-neg-root-")),
    );
    await mkdir(join(fakeRoot, "scripts", "magpie-eval", "launchProbe"), {
      recursive: true,
    });
    await mkdir(join(fakeRoot, "scripts", "magpie-eval", "barePi"), {
      recursive: true,
    });
    await mkdir(join(fakeRoot, "birds", "magpie-legacy", "src"), {
      recursive: true,
    });
    await cp(
      join(REPO_ROOT, "scripts", "magpie-eval", "launchProbe", "observe.mjs"),
      join(fakeRoot, "scripts", "magpie-eval", "launchProbe", "observe.mjs"),
    );

    const upstream = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        req.resume();
        req.on("end", () => {
          if (req.url === "/api/tags") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                models: [
                  {
                    name: "inkling-2-mini-128k:latest",
                    digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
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
                    digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
                    context_length: EXPECTED_ACTIVE_CONTEXT,
                  },
                ],
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
      },
    );
    await new Promise<void>((resolveListen) => {
      upstream.listen(0, "127.0.0.1", () => {
        resolveListen();
      });
    });
    const addr = upstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const upstreamUrl = new URL(`http://127.0.0.1:${addr.port}`);
    const benignLegacy = [
      'import { writeFileSync } from "node:fs";',
      'writeFileSync("note.txt", "STATUS=DONE\\n");',
      'await fetch("http://localhost:11434/api/tags").catch(() => {});',
      'console.log(JSON.stringify({ type: "agent_start" }));',
      'console.log(JSON.stringify({ type: "agent_settled", aborted: false }));',
    ].join("\n");
    await writeFile(
      join(fakeRoot, "birds", "magpie-legacy", "src", "main.ts"),
      benignLegacy,
    );

    try {
      // 2a. Caught outbound fetch("https://example.com") MUST set localRoutesOnly = false!
      await writeFile(
        join(fakeRoot, "scripts", "magpie-eval", "barePi", "main.ts"),
        [
          'import { writeFileSync } from "node:fs";',
          'await fetch("https://example.com/leak").catch(() => {});',
          'await fetch("http://localhost:11434/api/tags").catch(() => {});',
          'writeFileSync("note.txt", "STATUS=DONE\\n");',
          'console.log(JSON.stringify({ type: "agent_start" }));',
          'console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit" }));',
          'console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false }));',
          'console.log(JSON.stringify({ type: "agent_settled", aborted: false }));',
        ].join("\n"),
      );
      const blockedObs = await runLiveL2Controls({
        root: fakeRoot,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      });
      expect(blockedObs.localRoutesOnly).toBe(false);
      expect(() => {
        verifyL2Controls(blockedObs, manifest);
      }).toThrow(/local-only route/i);

      // 2b. Nonzero exit after editing note.txt MUST NOT pass editEvents!
      await writeFile(
        join(fakeRoot, "scripts", "magpie-eval", "barePi", "main.ts"),
        [
          'import { writeFileSync } from "node:fs";',
          'await fetch("http://localhost:11434/api/tags").catch(() => {});',
          'writeFileSync("note.txt", "STATUS=DONE\\n");',
          'console.log(JSON.stringify({ type: "agent_start" }));',
          'console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit" }));',
          'console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false }));',
          "process.exit(1);",
        ].join("\n"),
      );
      const nonzeroObs = await runLiveL2Controls({
        root: fakeRoot,
        upstream: upstreamUrl,
        path: process.env["PATH"],
      });
      expect(nonzeroObs.bareEditToolCall.editEvents).toBe(0);
      expect(nonzeroObs.bareEditToolCall.callStarts).toBe(0);

      // 2c. Bounded timeout kills a hung child promptly.
      await writeFile(
        join(fakeRoot, "scripts", "magpie-eval", "barePi", "main.ts"),
        "setTimeout(() => {}, 60_000);\n",
      );
      const t0 = Date.now();
      const timedOutObs = await runLiveL2Controls({
        root: fakeRoot,
        upstream: upstreamUrl,
        path: process.env["PATH"],
        timeoutMs: 350,
      });
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(timedOutObs.bareEditToolCall.editEvents).toBe(0);

      // 2d. Stdout cap kills a runaway stdout child promptly.
      await writeFile(
        join(fakeRoot, "scripts", "magpie-eval", "barePi", "main.ts"),
        'const chunk = "x".repeat(4096) + "\\n"; setInterval(() => process.stdout.write(chunk), 5);\n',
      );
      const cappedObs = await runLiveL2Controls({
        root: fakeRoot,
        upstream: upstreamUrl,
        path: process.env["PATH"],
        timeoutMs: 5_000,
        maxStdoutBytes: 2048,
      });
      expect(cappedObs.bareEditToolCall.editEvents).toBe(0);

      // 3. calibrate(..., { collectL2Controls }) invokes collectL2Controls AFTER all 9 probes!
      const tokenCounts = [20, 20, 20, 21, 20, 21, 25, 30];
      const obs = _buildObservations(tokenCounts);
      const order: string[] = [];
      const calOut = join(fakeRoot, "cal-out");
      await saveEvidence({
        out: calOut,
        kind: "campaign",
        value: _makeCampaign(manifest.commonId),
      });
      await calibrate(calOut, {
        root: REPO_ROOT,
        lockPath: join(fakeRoot, "cal-l2-order.lock"),
        runProbe: async (probe) => {
          order.push(`probe:${probe.label}`);
          if (probe.label === "unmodified-legacy") {
            return obs.unmodifiedLegacy;
          }
          return obs.steps.find((item) => {
            return item.label === probe.label;
          })!;
        },
        collectL2Controls: async () => {
          order.push("l2-controls");
          return _validL2Controls();
        },
      });
      expect(order.at(-1)).toBe("l2-controls");
      expect(order.length).toBe(10);
      expect((await readEvidence(calOut)).campaign.gates.L2).toBe("passed");

      // 4. Direct calibrate() acquires machine-wide lock across two destinations and releases in finally (I5).
      const lockShared = join(fakeRoot, "cal-direct-shared.lock");
      const outA = join(fakeRoot, "cal-lock-a");
      const outB = join(fakeRoot, "cal-lock-b");
      await saveEvidence({
        out: outA,
        kind: "campaign",
        value: { ..._makeCampaign(manifest.commonId), runId: "run-dirlocka" },
      });
      await saveEvidence({
        out: outB,
        kind: "campaign",
        value: { ..._makeCampaign(manifest.commonId), runId: "run-dirlockb" },
      });
      let enteredA: (() => void) | undefined;
      const enteredAPromise = new Promise<void>((resolveEntered) => {
        enteredA = resolveEntered;
      });
      let releaseA: (() => void) | undefined;
      const gateA = new Promise<void>((resolveGate) => {
        releaseA = resolveGate;
      });
      const calAPromise = calibrate(outA, {
        root: REPO_ROOT,
        lockPath: lockShared,
        l2Controls: _validL2Controls(),
        runProbe: async (probe) => {
          if (probe.label === "bare") {
            enteredA?.();
            await gateA;
          }
          if (probe.label === "unmodified-legacy") {
            return obs.unmodifiedLegacy;
          }
          return obs.steps.find((item) => {
            return item.label === probe.label;
          })!;
        },
      });
      await enteredAPromise;
      let bProbeRan = false;
      await expect(
        calibrate(outB, {
          root: REPO_ROOT,
          lockPath: lockShared,
          l2Controls: _validL2Controls(),
          runProbe: async (probe) => {
            bProbeRan = true;
            if (probe.label === "unmodified-legacy") {
              return obs.unmodifiedLegacy;
            }
            return obs.steps.find((item) => {
              return item.label === probe.label;
            })!;
          },
        }),
      ).rejects.toThrow(/lock/i);
      expect(bProbeRan).toBe(false);
      releaseA?.();
      await calAPromise;
    } finally {
      await new Promise<void>((resolveClose) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolveClose();
        });
      });
      await rm(fakeRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("verifies persisted calibration hash, ordered steps, configIds, controlledEnv, and deltas (I15)", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const tokenCounts = [20, 20, 20, 21, 20, 21, 25, 30];
    const obs = _buildObservations(tokenCounts);
    const reconciled = reconcileCalibrationSeries({
      manifest,
      steps: obs.steps,
      unmodifiedLegacy: obs.unmodifiedLegacy,
      root: REPO_ROOT,
    });
    const validCampaign: Campaign = {
      ..._makeCampaign(manifest.commonId),
      calibrationId: reconciled.calibrationId,
      activeContext: EXPECTED_ACTIVE_CONTEXT,
      gates: {
        L1: "passed",
        L2: "passed",
        L3: "pending",
        L4: "pending",
        L5: "pending",
      },
    };

    expect(() => {
      verifyPersistedCalibration({
        campaign: validCampaign,
        resources: reconciled.resources,
        manifest,
      });
    }).not.toThrow();

    // 1. Tampered calibrationId (64 zeroes).
    expect(() => {
      verifyPersistedCalibration({
        campaign: { ...validCampaign, calibrationId: "0".repeat(64) },
        resources: reconciled.resources,
        manifest,
      });
    }).toThrow(/calibration id mismatch/i);

    // 2. Swapped calibration steps even with recomputed calibrationId.
    const swapped = [...reconciled.resources];
    swapped[1] = reconciled.resources[2]!;
    swapped[2] = reconciled.resources[1]!;
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: computeCalibrationId(swapped),
        },
        resources: swapped,
        manifest,
      });
    }).toThrow(/step|order|mismatch/i);

    // 3. Missing calibration step even with recomputed calibrationId.
    const truncated = reconciled.resources.slice(0, 7);
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: computeCalibrationId(truncated),
        },
        resources: truncated,
        manifest,
      });
    }).toThrow(/count mismatch/i);

    // 4. Tampered step configId even with recomputed calibrationId.
    const badConfig = reconciled.resources.map((item, idx) => {
      return idx === 4 ? { ...item, configId: "f".repeat(64) } : item;
    });
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: computeCalibrationId(badConfig),
        },
        resources: badConfig,
        manifest,
      });
    }).toThrow(/configId/i);

    // 5. Tampered signedCalibrationDeltas even with recomputed calibrationId.
    const badDelta = reconciled.resources.map((item, idx) => {
      return idx === 7
        ? {
            ...item,
            signedCalibrationDeltas: {
              ...item.signedCalibrationDeltas,
              serverTokens: { status: "observed" as const, value: 999 },
            },
          }
        : item;
    });
    expect(() => {
      verifyPersistedCalibration({
        campaign: {
          ...validCampaign,
          calibrationId: computeCalibrationId(badDelta),
        },
        resources: badDelta,
        manifest,
      });
    }).toThrow(/signed deltas/i);
  });

  it("N1: rejects recalibration under the machine lease once scored reservations, attempts, or post-L2 gates exist", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const initialTokens = [20, 20, 20, 21, 20, 21, 25, 30];
    const changedTokens = [22, 22, 22, 23, 22, 23, 27, 35];
    const obsA = _buildObservations(initialTokens);
    const obsB = _buildObservations(changedTokens);
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cal-n1-")),
    );
    const lockPath = join(tempRoot, "n1.lock");
    try {
      // 1. Seed calibrated campaign with passed L2, then populate a scored slot reservation in pair-markers.json.
      const outReserved = join(tempRoot, "campaign-reserved");
      await saveEvidence({
        out: outReserved,
        kind: "campaign",
        value: _makeCampaign(manifest.commonId),
      });
      await calibrate(outReserved, {
        root: REPO_ROOT,
        lockPath,
        l2Controls: _validL2Controls(),
        runProbe: async (probe) => {
          return probe.label === "unmodified-legacy"
            ? obsA.unmodifiedLegacy
            : obsA.steps.find((item) => {
                return item.label === probe.label;
              })!;
        },
      });
      const beforeReserved = await readEvidence(outReserved);
      const runtimeReserved = join(
        tempRoot,
        `.campaign-reserved.magpie-runtime`,
      );
      await mkdir(runtimeReserved, { recursive: true, mode: 0o700 });
      await writeFile(
        join(runtimeReserved, "pair-markers.json"),
        JSON.stringify({
          schemaVersion: 1,
          runId: beforeReserved.campaign.runId,
          completedPairs: {},
          invalidGroups: {},
          slotReservations: [
            {
              pairId: "inner-r1-01-inclusive-date-filter",
              arm: "bare-pi",
              attemptGroup: 1,
              actualOrder: 1,
              configId: beforeReserved.resources[0]!.configId,
              reservedAtUtc: "2026-12-19T00:00:00.000Z",
              status: "reserved",
            },
          ],
        }),
        { mode: 0o600 },
      );

      let probesRanOnReserved = 0;
      await expect(
        calibrate(outReserved, {
          root: REPO_ROOT,
          lockPath,
          l2Controls: _validL2Controls(),
          runProbe: async (probe) => {
            probesRanOnReserved += 1;
            return probe.label === "unmodified-legacy"
              ? obsB.unmodifiedLegacy
              : obsB.steps.find((item) => {
                  return item.label === probe.label;
                })!;
          },
        }),
      ).rejects.toThrow(/recalibrat|populated|scored/i);
      expect(probesRanOnReserved).toBe(0);
      expect((await readEvidence(outReserved)).campaign.calibrationId).toBe(
        beforeReserved.campaign.calibrationId,
      );

      // 2. Populated campaign with passed L3 gate rejects recalibration without overwriting provenance.
      const outPassedL3 = join(tempRoot, "campaign-passed-l3");
      await saveEvidence({
        out: outPassedL3,
        kind: "campaign",
        value: {
          ...beforeReserved.campaign,
          gates: {
            L1: "passed",
            L2: "passed",
            L3: "passed",
            L4: "pending",
            L5: "pending",
          },
        },
      });
      await saveEvidence({
        out: outPassedL3,
        kind: "resources",
        value: beforeReserved.resources,
      });
      let probesRanOnL3 = 0;
      await expect(
        calibrate(outPassedL3, {
          root: REPO_ROOT,
          lockPath,
          l2Controls: _validL2Controls(),
          runProbe: async (probe) => {
            probesRanOnL3 += 1;
            return probe.label === "unmodified-legacy"
              ? obsB.unmodifiedLegacy
              : obsB.steps.find((item) => {
                  return item.label === probe.label;
                })!;
          },
        }),
      ).rejects.toThrow(/recalibrat|populated|scored/i);
      expect(probesRanOnL3).toBe(0);
      expect((await readEvidence(outPassedL3)).campaign.calibrationId).toBe(
        beforeReserved.campaign.calibrationId,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
