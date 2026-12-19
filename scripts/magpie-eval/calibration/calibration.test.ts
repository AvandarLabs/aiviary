import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../barePi/barePi.ts";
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
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  loadCalibrationManifest,
  reconcileCalibrationSeries,
  runLiveL2Controls,
  verifyL2Controls,
} from "./calibration.ts";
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
  });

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
  });

  it("runs real default calibrate(out) end-to-end against local fake Ollama without stubbing execProbe", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const tokenCounts = [20, 20, 20, 21, 20, 21, 25, 30, 30];
    let chatIndex = 0;
    let tagsHits = 0;
    const upstream: Server = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        req.resume();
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
        upstream: new URL(`http://127.0.0.1:${addr.port}`),
        l2Controls: _validL2Controls(),
      });
      expect(resources).toHaveLength(8);
      expect(chatIndex).toBe(9);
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

      // Wrong activeContext fails verifyL2Controls.
      psContextLength = 32768;
      const wrongCtx = await runLiveL2Controls({
        root: REPO_ROOT,
        upstream: new URL(`http://127.0.0.1:${addr.port}`),
        path: process.env["PATH"],
      });
      expect(() => {
        verifyL2Controls(wrongCtx, manifest);
      }).toThrow(/active context/i);
    } finally {
      await new Promise<void>((resolvePromise) => {
        upstream.closeAllConnections();
        upstream.close(() => {
          resolvePromise();
        });
      });
    }
  }, 60_000);
});
