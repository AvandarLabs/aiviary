import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../../barePi/barePi.ts";
import { probeLaunch } from "../../launchProbe/launchProbe.ts";
import { isRecord } from "../../shared/fsNoFollow.ts";
import type { Meter } from "../meter.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

/** Builds a minimal valid first chat request matching the wire schema. */
export function buildSyntheticChatRequest(taskText = "Reply with OK."): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 32768,
      messages: [
        {
          role: "system",
          content: [
            "You are a coding assistant.",
            "<tools>\nread, bash, edit, write\n</tools>",
            "<rules>\nStay focused.\n</rules>",
            "<docs>\n- Main documentation: /run/m2/home/launch/package/README.md\n</docs>",
            "<cwd>\n/app\n</cwd>",
          ].join("\n\n"),
        },
        { role: "user", content: taskText },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    }),
    "utf8",
  );
}

/** Builds a compaction follow-up request payload without tools. */
export function buildCompactionRequest(): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 4096,
      messages: [{ role: "user", content: "Compact prior conversation." }],
    }),
    "utf8",
  );
}

/** Extracts an observed integer value or fails the assertion if unknown. */
export function observedValue(
  field: { status: "observed"; value: number } | { status: "unknown" },
): number {
  expect(field.status).toBe("observed");
  return field.status === "observed" ? field.value : -1;
}

/** Records a clean exit code 0 process termination on `meter`. */
export function recordNormalExit(meter: Meter): void {
  meter.recordProcessExit({
    exitCode: 0,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    stopConfirmed: true,
  });
}

/** Normalizes probe-specific paths to canonical evaluation paths. */
function _normalizeProbedBody(
  body: Record<string, unknown>,
  packageDir: string,
  cwd: string,
): Buffer {
  const cloned = structuredClone(body);
  const messages = cloned["messages"];
  if (Array.isArray(messages) && isRecord(messages[0])) {
    const content = messages[0]["content"];
    if (typeof content === "string") {
      messages[0]["content"] = content
        .replaceAll(packageDir, CANONICAL_PACKAGE_DIR)
        .replaceAll(cwd, EVAL_CWD);
    }
  }
  return Buffer.from(JSON.stringify(cloned), "utf8");
}

/** Probes a real bare-pi launch and returns normalized first-request bytes. */
export async function createProbedBareRequest(): Promise<{
  bytes: Buffer;
  cleanup: () => Promise<void>;
}> {
  const probeRoot = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-meter-")),
  );
  const cwd = join(probeRoot, "app");
  const home = join(probeRoot, "bare-home");
  await mkdir(cwd, { recursive: true });
  const baseEnv = buildSterileArmEnv({ arm: "bare-pi", home });
  const env = { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] };
  const probe = await probeLaunch({
    entry: join(REPO_ROOT, "scripts", "magpie-eval", "barePi", "main.ts"),
    args: [],
    cwd,
    env,
    input: "Reply with OK.",
    birdHome: home,
    home,
    fakeOllama: true,
  });
  if (probe.exitCode !== 0) {
    throw new Error(`bare-pi probe stderr: ${probe.stderr}`);
  }
  const chat = probe.requests.find((request) => {
    return request.method === "POST" && request.url === "/v1/chat/completions";
  });
  if (chat === undefined || !isRecord(chat.body)) {
    throw new Error("bare-pi probe did not capture a chat request.");
  }
  return {
    bytes: _normalizeProbedBody(
      chat.body,
      probe.childEnv["PI_PACKAGE_DIR"] ?? "",
      cwd,
    ),
    cleanup: async () => {
      await rm(probeRoot, { recursive: true, force: true });
    },
  };
}
