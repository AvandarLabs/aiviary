import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { buildSterileArmEnv, EVAL_PATH } from "../barePi/barePi.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../shared/processGroup.ts";
import { KILL_GRACE_MS } from "./l2ControlTypes.ts";
import type {
  ArmControlProcessSpecOptions,
  SpawnArmControlChildOptions,
  SpawnedArmControlResult,
} from "./l2ControlTypes.ts";

const OBSERVE_LOG_RECORD_SCHEMA = z.looseObject({
  kind: z.string().min(1),
  blocked: z.boolean().optional(),
  redirectedToFake: z.boolean().optional(),
});

const PI_TOOL_RESULT_PART_SCHEMA = z.looseObject({
  text: z.string().optional(),
});

const PI_TOOL_RESULT_OBJECT_SCHEMA = z.looseObject({
  content: z.array(PI_TOOL_RESULT_PART_SCHEMA).optional(),
});

const PI_TOOL_RESULT_SCHEMA = z.union([
  z.string(),
  PI_TOOL_RESULT_OBJECT_SCHEMA,
]);

const PI_JSONL_EVENT_SCHEMA = z.looseObject({
  type: z.string().min(1),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  result: z.unknown().optional(),
});

/**
 * Validates an `observe.jsonl` log using Zod, returning `true` only when
 * `observe.mjs` loaded (`ready` event), every line is valid JSON, and zero
 * blocked outbound connection records occurred.
 *
 * @param logText UTF-8 text of `observe.jsonl`.
 * @returns `true` iff local-only routing was proven with zero blocked calls.
 */
export function verifyObserveLogLocalRoutes(logText: string): boolean {
  const lines = logText
    .split("\n")
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== "";
    });
  if (lines.length === 0) {
    return false;
  }
  let sawReady = false;
  let sawBlocked = false;
  let sawMalformed = false;
  lines.forEach((line) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      sawMalformed = true;
      return;
    }
    const parsed = OBSERVE_LOG_RECORD_SCHEMA.safeParse(parsedJson);
    if (!parsed.success) {
      sawMalformed = true;
      return;
    }
    if (parsed.data.kind === "ready") {
      sawReady = true;
    }
    if (parsed.data.kind === "connection" && parsed.data.blocked === true) {
      sawBlocked = true;
    }
  });
  return sawReady && !sawBlocked && !sawMalformed;
}

/** Builds `--import` URL for `observe.mjs` routing Ollama to `relayPort`. */
function _buildRelayRedirectImport(
  root: string,
  probeDir: string,
  relayPort: number,
): string {
  const observePath = join(
    root,
    "scripts",
    "magpie-eval",
    "launchProbe",
    "observe.mjs",
  );
  const observeHref = pathToFileURL(observePath).href;
  const probeConfig = {
    logPath: join(probeDir, "observe.jsonl"),
    watchPrefixes: [],
    fakePort: relayPort,
    observeHref,
    role: "wrapper",
  };
  const url = new URL(observeHref);
  url.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(probeConfig), "utf8").toString("base64url"),
  );
  return url.href;
}

/** Builds argv and sterile env for spawning an unmodified L2 control arm. */
function _buildArmControlProcessSpec(
  options: Readonly<ArmControlProcessSpecOptions>,
): { argv: string[]; env: Record<string, string> } {
  const entry =
    options.arm === "bare-pi"
      ? join(options.root, "scripts", "magpie-eval", "barePi", "main.ts")
      : join(options.root, "birds", "magpie-legacy", "src", "main.ts");
  const armArgs =
    options.arm === "bare-pi" ? [] : ["--mode", "json", "--print"];
  const relayPort = Number(options.relayUrl.port || "11434");
  const importArgs = [
    "--import",
    _buildRelayRedirectImport(options.root, options.probeDir, relayPort),
  ];
  const env = buildSterileArmEnv({
    arm: options.arm,
    home: options.homeDir,
    path: options.path ?? EVAL_PATH,
  });
  return { argv: [...importArgs, entry, ...armArgs], env };
}

/** Terminates a child via `SIGTERM`, escalating to group `SIGKILL` after grace. */
function _terminateControlChild(child: ChildProcess): NodeJS.Timeout {
  signalProcessGroup(child, "SIGTERM");
  const escalation = setTimeout(() => {
    signalProcessGroup(child, "SIGKILL");
  }, KILL_GRACE_MS);
  escalation.unref();
  return escalation;
}

/** Creates bounded timeout and kill escalation controls for a child process. */
function _createChildGuard(
  child: ChildProcess,
  timeoutMs: number,
): {
  stopChild: () => void;
  clearTimers: () => void;
  didTimeout: () => boolean;
} {
  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  const stopChild = (): void => {
    if (killTimer === undefined) {
      killTimer = _terminateControlChild(child);
    }
  };
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    stopChild();
  }, timeoutMs);
  timeoutHandle.unref();
  return {
    stopChild,
    clearTimers: () => {
      clearTimeout(timeoutHandle);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
    },
    didTimeout: () => {
      return timedOut;
    },
  };
}

type CollectControlChildOptions = {
  prompt: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  cleanupGraceMs?: number;
  cleanupKillConfirmMs?: number;
};

/** Confirms control child group exit and settles or rejects accordingly. */
async function _confirmControlGroupExited(
  child: ChildProcess,
  options: Readonly<{
    forceImmediateKill: boolean;
    graceMs?: number;
    killConfirmMs?: number;
    cause?: Error;
  }>,
): Promise<void> {
  const groupExited = await ensureProcessGroupExited(child, {
    forceImmediateKill: options.forceImmediateKill,
    graceMs: options.graceMs,
    killConfirmMs: options.killConfirmMs,
  });
  if (!groupExited) {
    throw new Error(
      `L2 control process group ${child.pid ?? "unknown"} remained alive after SIGKILL cleanup.`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
  }
}

/** Attaches bounded stdout capture and writes prompt to control stdin. */
function _attachControlIo(
  child: ChildProcess,
  options: Readonly<{
    prompt: string;
    maxStdoutBytes: number;
    onOverflow: () => void;
  }>,
): { getStdout: () => { exceeded: boolean; lines: string[] } } {
  const chunks: Buffer[] = [];
  let stdoutBytes = 0;
  let exceeded = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (exceeded) {
      return;
    }
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > options.maxStdoutBytes) {
      exceeded = true;
      options.onOverflow();
      return;
    }
    chunks.push(chunk);
  });
  child.stderr?.resume();
  child.stdin?.on("error", () => {});
  child.stdin?.end(Buffer.from(options.prompt, "utf8"));
  return {
    getStdout: () => {
      return {
        exceeded,
        lines: Buffer.concat(chunks).toString("utf8").split("\n"),
      };
    },
  };
}

/** Attaches bounded timeout, stdout cap, and close handlers to `child`. */
function _collectControlChildResult(
  child: ChildProcess,
  options: Readonly<CollectControlChildOptions>,
): Promise<SpawnedArmControlResult> {
  return new Promise((resolvePromise, reject) => {
    const guard = _createChildGuard(child, options.timeoutMs);
    const io = _attachControlIo(child, {
      prompt: options.prompt,
      maxStdoutBytes: options.maxStdoutBytes,
      onOverflow: guard.stopChild,
    });
    child.once("error", (error) => {
      guard.clearTimers();
      void _confirmControlGroupExited(child, {
        forceImmediateKill: true,
        killConfirmMs: options.cleanupKillConfirmMs,
        cause: error,
      }).then(() => {
        reject(error);
      }, reject);
    });
    child.once("close", (code, signal) => {
      guard.clearTimers();
      void _confirmControlGroupExited(child, {
        forceImmediateKill: false,
        graceMs: options.cleanupGraceMs ?? KILL_GRACE_MS,
        killConfirmMs: options.cleanupKillConfirmMs,
      }).then(() => {
        const output = io.getStdout();
        resolvePromise({
          exitCode: code,
          signal,
          timedOut: guard.didTimeout(),
          stdoutExceeded: output.exceeded,
          stdoutLines: output.lines,
        });
      }, reject);
    });
  });
}

/** Spawns an unmodified arm wrapper with bounded timeout and stdout cap. */
export function spawnArmControlChild(
  options: Readonly<SpawnArmControlChildOptions>,
): Promise<SpawnedArmControlResult> {
  const { argv, env } = _buildArmControlProcessSpec(options);
  const child = spawn(process.execPath, argv, {
    cwd: options.cwd,
    env: { ...env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  return _collectControlChildResult(child, {
    prompt: options.prompt,
    timeoutMs: options.timeoutMs,
    maxStdoutBytes: options.maxStdoutBytes,
    cleanupGraceMs: options.cleanupGraceMs,
    cleanupKillConfirmMs: options.cleanupKillConfirmMs,
  });
}

/** Extracts text snippets from a Zod-validated pi `tool_execution_end`. */
function _extractToolResultText(result: unknown): string {
  const parsed = PI_TOOL_RESULT_SCHEMA.safeParse(result);
  if (!parsed.success) {
    return "";
  }
  if (typeof parsed.data === "string") {
    return parsed.data;
  }
  return (parsed.data.content ?? [])
    .map((part) => {
      return part.text ?? "";
    })
    .join("\n");
}

/** Checks Zod-validated pi JSONL lines for on-disk `vcc_recall` success. */
export function didObserveSuccessfulVccRecall(
  lines: readonly string[],
): boolean {
  const recallIds = new Set<string>();
  let verified = false;
  lines.forEach((rawLine) => {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return;
    }
    const checked = PI_JSONL_EVENT_SCHEMA.safeParse(parsedJson);
    if (!checked.success) {
      return;
    }
    const event = checked.data;
    const callId = event.toolCallId ?? "";
    if (
      event.type === "tool_execution_start" &&
      event.toolName === "vcc_recall" &&
      callId !== ""
    ) {
      recallIds.add(callId);
      return;
    }
    if (
      event.type === "tool_execution_end" &&
      (event.toolName === "vcc_recall" || recallIds.has(callId)) &&
      event.isError !== true
    ) {
      const text = _extractToolResultText(event.result);
      if (text.trim() !== "" && !text.includes("No session file available.")) {
        verified = true;
      }
    }
  });
  return verified;
}

/** Recursively checks whether `dirPath` holds a non-empty `.jsonl` file. */
export async function hasNonEmptySessionJsonl(
  dirPath: string,
): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  const flags = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        return false;
      }
      if (entry.isDirectory()) {
        return hasNonEmptySessionJsonl(fullPath);
      }
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stats = await lstat(fullPath);
        return stats.size > 0;
      }
      return false;
    }),
  );
  return flags.some(Boolean);
}

/** Reads `observe.jsonl` inside `probeDir` and verifies local-only routes. */
export async function readAndVerifyProbeRoutes(
  probeDir: string,
): Promise<boolean> {
  try {
    const rawLog = await readFile(join(probeDir, "observe.jsonl"), "utf8");
    return verifyObserveLogLocalRoutes(rawLog);
  } catch {
    return false;
  }
}
