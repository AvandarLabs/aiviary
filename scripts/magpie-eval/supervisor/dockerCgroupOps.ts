import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  buildColimaCgroupCommand,
  detectActiveDockerContext,
  execColimaCgroupCommand,
  getCgroupBackendFromDockerContext,
  getFullContainerIdFromContainerRef,
} from "./cgroup.ts";
import type { ColimaCgroupOp } from "./cgroup.ts";
import {
  buildCgroupFallbackWorkerKillArgv,
  execDockerControl,
} from "./dockerExec.ts";
import { assertValidCgroupName } from "./dockerTypes.ts";
import type { KillCgroupResult } from "./dockerTypes.ts";

const execFileAsync = promisify(execFile);

/** Polls worker `cgroup.procs` until empty or deadline expires. */
async function _pollCgroupEmpty(
  readProcs: () => Promise<string>,
  deadlineMs: number,
): Promise<boolean> {
  const procs = (await readProcs()).trim();
  if (procs === "") {
    return true;
  }
  if (Date.now() >= deadlineMs) {
    return false;
  }
  await new Promise((resolvePromise) => {
    setTimeout(resolvePromise, 25);
  });
  return _pollCgroupEmpty(readProcs, deadlineMs);
}

/** Runs one Colima host-side cgroup v2 op for container and cgroup leaf. */
async function _runColimaCgroupOp(options: {
  op: ColimaCgroupOp;
  containerId: string;
  cgroupName: string;
  dockerContext: string;
  containerPid?: string;
}): Promise<string> {
  const fullContainerId = await getFullContainerIdFromContainerRef(
    options.containerId,
  );
  return execColimaCgroupCommand(
    buildColimaCgroupCommand({
      op: options.op,
      fullContainerId,
      cgroupName: options.cgroupName,
      containerPid: options.containerPid,
      dockerContext: options.dockerContext,
    }),
  );
}

/** Attaches a gated worker PID to its worker cgroup without opening gate. */
export async function attachWorkerPidToCgroup(options: {
  containerId: string;
  cgroupName: string;
  pid: string;
}): Promise<void> {
  const dockerContext = await detectActiveDockerContext();
  if (getCgroupBackendFromDockerContext({ dockerContext }) === "colima-host") {
    await _runColimaCgroupOp({
      op: "attach",
      containerId: options.containerId,
      cgroupName: options.cgroupName,
      dockerContext,
      containerPid: options.pid,
    });
    return;
  }
  await execDockerControl(options.containerId, [
    "sh",
    "-c",
    'printf "%s\\n" "$2" > "$1/cgroup.procs"',
    "magpie-cgroup-attach",
    `/sys/fs/cgroup/${options.cgroupName}`,
    options.pid,
  ]);
}

/** Releases a gated worker FIFO with bounded timeout and abort support. */
export async function openWorkerGateFifo(options: {
  containerId: string;
  gateFifoPath: string;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<void> {
  const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  await execDockerControl(
    options.containerId,
    [
      "sh",
      "-c",
      'if command -v timeout >/dev/null 2>&1; then exec timeout -k 1 "$2" sh -c \'printf "go\\n" > "$1" && rm -f "$1"\' magpie-gate-write "$1"; else printf "go\\n" > "$1" && rm -f "$1"; fi',
      "magpie-gate-go",
      options.gateFifoPath,
      String(timeoutSeconds),
    ],
    { timeoutMs: options.timeoutMs, signal: options.signal },
  );
}

/** Verifies root owns the delegated worker cgroup leaf. */
export async function verifyLiveCgroup(
  containerId: string,
  cgroupName: string,
): Promise<void> {
  assertValidCgroupName(cgroupName);
  const dockerContext = await detectActiveDockerContext();
  if (getCgroupBackendFromDockerContext({ dockerContext }) === "colima-host") {
    await _runColimaCgroupOp({
      op: "verify",
      containerId,
      cgroupName,
      dockerContext,
    });
    return;
  }
  const cgroupPath = `/sys/fs/cgroup/${cgroupName}`;
  await execDockerControl(containerId, [
    "sh",
    "-c",
    'mkdir -p "$1" && chown 0:0 "$1" && chmod 0755 "$1" && chmod 0644 "$1/cgroup.procs" "$1/cgroup.freeze" && test -w "$1/cgroup.freeze" -a -r "$1/cgroup.procs"',
    "magpie-cgroup-verify",
    cgroupPath,
  ]);
}

/** Writes `"1"` or `"0"` to the root-owned worker cgroup's `cgroup.freeze`. */
export async function setLiveCgroupFreeze(
  containerId: string,
  cgroupName: string,
  value: "0" | "1",
): Promise<void> {
  assertValidCgroupName(cgroupName);
  const dockerContext = await detectActiveDockerContext();
  if (getCgroupBackendFromDockerContext({ dockerContext }) === "colima-host") {
    await _runColimaCgroupOp({
      op: value === "1" ? "freeze" : "unfreeze",
      containerId,
      cgroupName,
      dockerContext,
    });
    return;
  }
  const cgroupPath = `/sys/fs/cgroup/${cgroupName}`;
  await execDockerControl(containerId, [
    "sh",
    "-c",
    'printf "%s\\n" "$2" > "$1/cgroup.freeze"',
    "magpie-freeze",
    cgroupPath,
    value,
  ]);
}

/** Kills and polls an in-container writable cgroup v2 leaf. */
async function _killInContainerCgroup(
  containerId: string,
  cgroupName: string,
  timeoutMs: number,
): Promise<KillCgroupResult> {
  const cgroupPath = `/sys/fs/cgroup/${cgroupName}`;
  const output = await execDockerControl(containerId, [
    "sh",
    "-c",
    'if [ -w "$1/cgroup.kill" ]; then printf "1\\n" > "$1/cgroup.kill"; else printf "__MAGPIE_FALLBACK_KILL__\\n"; cat "$1/cgroup.procs" 2>/dev/null || true; fi',
    "magpie-kill",
    cgroupPath,
  ]);
  if (output.startsWith("__MAGPIE_FALLBACK_KILL__")) {
    const pids = output.split(/\s+/).filter((token) => {
      return /^[0-9]+$/.test(token);
    });
    if (pids.length > 0) {
      await execFileAsync(
        "docker",
        buildCgroupFallbackWorkerKillArgv(containerId, pids),
      ).catch(() => {});
    }
  }
  const confirmed = await _pollCgroupEmpty(() => {
    return execDockerControl(containerId, [
      "cat",
      `${cgroupPath}/cgroup.procs`,
    ]);
  }, Date.now() + timeoutMs);
  return { confirmed };
}

/** Kills all processes in the root-owned worker cgroup and polls empty. */
export async function killLiveCgroup(
  containerId: string,
  cgroupName: string,
  timeoutMs: number,
): Promise<KillCgroupResult> {
  assertValidCgroupName(cgroupName);
  const dockerContext = await detectActiveDockerContext();
  if (getCgroupBackendFromDockerContext({ dockerContext }) !== "colima-host") {
    return _killInContainerCgroup(containerId, cgroupName, timeoutMs);
  }
  await _runColimaCgroupOp({
    op: "kill",
    containerId,
    cgroupName,
    dockerContext,
  });
  const confirmed = await _pollCgroupEmpty(() => {
    return _runColimaCgroupOp({
      op: "read-procs",
      containerId,
      cgroupName,
      dockerContext,
    });
  }, Date.now() + timeoutMs);
  return { confirmed };
}
