import type { Server, ServerResponse } from "node:http";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../../barePi/barePi.ts";
import { CALIBRATION_PROBE_LABELS } from "../../evidence/schemas.ts";
import type {
  CalibrationProbeLabel,
  Campaign,
  ObservedCount,
} from "../../evidence/schemas.ts";
import { probeLaunch } from "../../launchProbe/launchProbe.ts";
import {
  CALIBRATION_NEUTRAL_INPUT,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
} from "../calibration.ts";
import type {
  CalibrationProbeObservation,
  L2ControlVerification,
} from "../calibration.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");
export const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

export const HEX_A = "a".repeat(64);
export const HEX_B = "b".repeat(64);
export const DIG_A = `sha256:${HEX_A}`;
export const DIG_B = `sha256:${HEX_B}`;

/** Shared canonical request fixtures captured from both arms. */
export type ProbeFixtureBodies = {
  probeRoot: string;
  bareRequest: Record<string, unknown>;
  legacyRequest: Record<string, unknown>;
  vccOnlyRequest: Record<string, unknown>;
};

/** Runs `probeLaunch` for one arm and returns canonicalized first body. */
export async function captureCanonicalArmRequest(options: {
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
  const chat = probe.requests.find((request) => {
    return request.method === "POST" && request.url === "/v1/chat/completions";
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

/** Captures canonical bare, legacy, and vcc-only request bodies in temp dir. */
export async function createProbeFixtureBodies(
  prefix = "magpie-calibration-",
): Promise<ProbeFixtureBodies> {
  const probeRoot = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const cwd = join(probeRoot, "app");
  await mkdir(cwd, { recursive: true });
  const bareRequest = await captureCanonicalArmRequest({
    arm: "bare-pi",
    cwd,
    home: join(probeRoot, "bare-home"),
  });
  const legacyRequest = await captureCanonicalArmRequest({
    arm: "magpie-legacy",
    cwd,
    home: join(probeRoot, "legacy-home"),
  });
  const vccOnlyRequest = structuredClone(legacyRequest);
  const messages = vccOnlyRequest["messages"] as Array<{ content: string }>;
  messages[0]!.content = messages[0]!.content.replace(
    /\n\n<addendum>\n[\s\S]*?\n<\/addendum>/,
    "",
  );
  return { probeRoot, bareRequest, legacyRequest, vccOnlyRequest };
}

/** Builds 8 step observations plus unmodified-legacy from fixture bodies. */
export function buildTestObservations(
  fixtures: Readonly<ProbeFixtureBodies>,
  tokenCounts: readonly number[],
): {
  steps: CalibrationProbeObservation[];
  unmodifiedLegacy: CalibrationProbeObservation;
} {
  const bodyFor = (label: CalibrationProbeLabel): Buffer => {
    if (label === "vcc") {
      return Buffer.from(JSON.stringify(fixtures.vccOnlyRequest), "utf8");
    }
    if (label === "addendum") {
      return Buffer.from(JSON.stringify(fixtures.legacyRequest), "utf8");
    }
    return Buffer.from(JSON.stringify(fixtures.bareRequest), "utf8");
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
      body: Buffer.from(JSON.stringify(fixtures.legacyRequest), "utf8"),
      firstPromptTokens: {
        status: "observed",
        value: tokenCounts[7]!,
      },
    },
  };
}

const DEFAULT_TEST_CLEAN_INPUT_HASHES: Campaign["cleanInputHashes"] = {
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
};

const DEFAULT_TEST_VERSIONS: Campaign["versions"] = {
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
};

const DEFAULT_TEST_DIGESTS: Campaign["digests"] = {
  platform: DIG_A,
  innerImage: DIG_A,
  supervisorImage: DIG_B,
  outerImages: {
    "constraints-scheduling": DIG_A,
    "log-summary-date-ranges": DIG_A,
    "multi-source-data-merger": DIG_A,
  },
  model: EXPECTED_MODEL_DIGEST,
};

/** Builds a valid campaign manifest matching `commonId` for tests. */
export function createTestCampaign(commonId: string): Campaign {
  return {
    schemaVersion: 1,
    runId: "run-cal2026a",
    revision: "1".repeat(40),
    cleanInputHashes: structuredClone(DEFAULT_TEST_CLEAN_INPUT_HASHES),
    machineClass: "apple-silicon-arm64",
    os: "darwin",
    arch: "arm64",
    versions: structuredClone(DEFAULT_TEST_VERSIONS),
    digests: structuredClone(DEFAULT_TEST_DIGESTS),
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
export function createValidL2Controls(): L2ControlVerification {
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

/** Starts an HTTP server on an ephemeral loopback port and returns its URL. */
export async function listenLocalServer(server: Server): Promise<URL> {
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address.");
  }
  return new URL(`http://127.0.0.1:${address.port}`);
}

/** Closes an HTTP server and all open connections cleanly. */
export async function closeLocalServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.closeAllConnections();
    server.close(() => {
      resolveClose();
    });
  });
}

/** Writes one OpenAI-compatible SSE chat completion response to `response`. */
export function sendMockSse(
  response: ServerResponse,
  delta: Record<string, unknown>,
  finishReason: string,
  promptTokens: number,
  completionTokens: number,
): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
      },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
}
