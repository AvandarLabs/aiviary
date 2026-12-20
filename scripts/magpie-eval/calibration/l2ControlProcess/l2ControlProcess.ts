import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSterileArmEnv, EVAL_PATH } from "../../barePi/barePi.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../../shared/processGroupUtils/processGroupUtils.ts";
import { KILL_GRACE_MS } from "../l2ControlTypes.ts";
import type {
  ArmControlProcessSpecOptions,
  SpawnArmControlChildOptions,
  SpawnedArmControlResult,
} from "../l2ControlTypes.ts";
import { verifyObserveLogLocalRoutes } from "./controlProcessVerifyHelpers.ts";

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

/**
 * Terminates a child via `SIGTERM`, escalating to group `SIGKILL` after grace.
 */
function _terminateControlChild(child: ChildProcess): NodeJS.Timeout {
  signalProcessGroup({ child, signalName: "SIGTERM" });
  const escalation = setTimeout(() => {
    signalProcessGroup({ child, signalName: "SIGKILL" });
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
  const groupExited = await ensureProcessGroupExited({
    child,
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
