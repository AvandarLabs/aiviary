import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type {
  ArmProcessTimeoutOptions,
  CliPtyOptions,
  SpawnProcessOutcome,
} from "./cliFixture.types.ts";

const _PTY_DRIVER_PATH = fileURLToPath(
  new URL("../../../planning/__tests__/drivePlanningPty.py", import.meta.url),
);

const _TERMIOS_FLAGS_SCHEMA = z.object({
  iflag: z.number().int(),
  oflag: z.number().int(),
  cflag: z.number().int(),
  lflag: z.number().int(),
});

const _PTY_DRIVER_RESULT_SCHEMA = z.object({
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  termiosBefore: _TERMIOS_FLAGS_SCHEMA,
  termiosAfter: _TERMIOS_FLAGS_SCHEMA,
  termiosRestored: z.boolean(),
  stepsCompleted: z.number().int().nonnegative(),
  scriptError: z.string().nullable(),
});

/** Options for spawning a Node child inside a controlled real POSIX PTY. */
export type SpawnPtyProcessOptions = {
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  pty: Readonly<CliPtyOptions>;
  timeoutMs: number;
  armProcessTimeout: (
    options: Readonly<ArmProcessTimeoutOptions>,
  ) => () => void;
  awaitSpawnOutcome: (
    options: Readonly<{
      child: ChildProcess;
      clearTimers: () => void;
      hasTimedOut: () => boolean;
    }>,
  ) => Promise<SpawnProcessOutcome>;
};

/** Builds JSON payload sent over stdin to `drivePlanningPty.py`. */
function _buildPtyDriverPayload(
  options: Readonly<SpawnPtyProcessOptions>,
): string {
  const env = {
    TERM: "xterm-256color",
    ...options.env,
  };
  return JSON.stringify({
    argv: [process.execPath, ...options.args],
    cwd: options.cwd,
    env,
    timeoutMs: options.timeoutMs,
    rows: options.pty.rows ?? 30,
    cols: options.pty.cols ?? 120,
    slaveMode: options.pty.slaveMode,
    steps: options.pty.steps,
  });
}

/** Validates and converts `drivePlanningPty.py` JSON output into an outcome. */
function _parsePtyDriverOutcome(
  driverOutcome: Readonly<SpawnProcessOutcome>,
): SpawnProcessOutcome {
  if (driverOutcome.timedOut || driverOutcome.code !== 0) {
    throw new Error(
      `drivePlanningPty.py failed (code=${String(driverOutcome.code)}, timedOut=${String(driverOutcome.timedOut)}): ${driverOutcome.stderr}`,
    );
  }
  const parsed = _PTY_DRIVER_RESULT_SCHEMA.parse(
    JSON.parse(driverOutcome.stdout),
  );
  return {
    code: parsed.code ?? undefined,
    // Python signal.Signals(...).name yields valid NodeJS.Signals names.
    signal: (parsed.signal as NodeJS.Signals | null) ?? undefined,
    timedOut: parsed.timedOut,
    stdout: parsed.stdout,
    stderr: parsed.stderr,
    pty: {
      termiosBefore: parsed.termiosBefore,
      termiosAfter: parsed.termiosAfter,
      termiosRestored: parsed.termiosRestored,
      stepsCompleted: parsed.stepsCompleted,
      ...(parsed.scriptError !== null
        ? { scriptError: parsed.scriptError }
        : {}),
    },
  };
}

/** Runs an async Node child process inside a real POSIX PTY via Python 3. */
export async function runNodeProcessInPty(
  options: Readonly<SpawnPtyProcessOptions>,
): Promise<SpawnProcessOutcome> {
  const isDetached = process.platform !== "win32";
  const child = spawn("python3", ["-B", _PTY_DRIVER_PATH], {
    cwd: options.cwd,
    env: { PATH: process.env["PATH"] },
    detached: isDetached,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let timedOut = false;
  const clearTimers = options.armProcessTimeout({
    child,
    isDetached,
    timeoutMs: options.timeoutMs + 15_000,
    onTimeout: () => {
      timedOut = true;
    },
  });
  child.stdin.on("error", () => {});
  const outcomePromise = options.awaitSpawnOutcome({
    child,
    clearTimers,
    hasTimedOut: () => {
      return timedOut;
    },
  });
  child.stdin.end(_buildPtyDriverPayload(options));
  return _parsePtyDriverOutcome(await outcomePromise);
}
