import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { RunChildOptions, RunChildResult } from "../probeTypes.ts";
import {
  bindChildLifecycle,
  createSettlementGate,
  createTimeoutHandler,
  wireChildIo,
} from "./childLifecycleHelpers.ts";
import { attachChildTimers } from "./childReadySignalHelpers.ts";

const DEFAULT_TEARDOWN_DEADLINE_MS = 3_000;

/** Inline Python PTY driver used to exercise interactive TUI launches. */
export const PTY_DRIVER = `
import os, pty, select, signal, subprocess, sys
ack_path = sys.argv[1]
argv = sys.argv[2:]
master, slave = pty.openpty()
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
def forward(signum, _frame):
    if proc.poll() is None:
        try:
            proc.send_signal(signum)
            if ack_path:
                with open(ack_path, "w", encoding="utf-8") as handle:
                    handle.write(f"{signum}\\n")
        except ProcessLookupError:
            pass
signal.signal(signal.SIGTERM, forward)
signal.signal(signal.SIGINT, forward)
out = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            data = os.read(master, 4096)
            if not data:
                break
            out.extend(data)
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except OSError:
            break
    if proc.poll() is not None:
        break
os.close(master)
code = proc.wait()
sys.exit(code if code >= 0 else 128 + (-code))
`;

/** Spawns the detached child process for `runObservedChild`. */
function _spawnObservedProcess(
  options: Readonly<RunChildOptions>,
): ChildProcess {
  return spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    detached: process.platform !== "win32",
  });
}

/**
 * Spawns the observed driver process with stdin, RPC, signal, and timeout
 * teardown confirmation. Used by `probeLaunch` and launchProbe signal tests.
 *
 * @param options Child command, args, environment, and signal/timeout settings.
 * @returns Final exit code, signal delivery status, output, and RPC responses.
 */
export function runObservedChild(
  options: Readonly<RunChildOptions>,
): Promise<RunChildResult> {
  return new Promise((resolvePromise, reject) => {
    const teardownMs =
      options.teardownTimeoutMs ?? DEFAULT_TEARDOWN_DEADLINE_MS;
    const gate = createSettlementGate({ resolvePromise, reject });
    let timedOutError: Error | undefined;
    const child = _spawnObservedProcess(options);
    const output = { stdout: "", stderr: "" };
    const rpcResponses: Array<Record<string, unknown>> = [];
    const rpcDriver = wireChildIo({ child, options, rpcResponses, output });
    const onTimeout = createTimeoutHandler({
      child,
      teardownMs,
      gate,
      onRecorded: (error) => {
        timedOutError = error;
      },
    });
    const timers = attachChildTimers({
      child,
      options,
      onCleanup: () => {
        rpcDriver?.cleanup();
      },
      onTimeout,
    });
    bindChildLifecycle({
      child,
      options,
      output,
      rpcResponses,
      timers,
      teardownMs,
      getTimedOutError: () => {
        return timedOutError;
      },
      settleResolve: gate.settleResolve,
      settleReject: gate.settleReject,
    });
  });
}
