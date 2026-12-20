import { execFile } from "node:child_process";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { verifyBaseline } from "../baseline/baseline.ts";
import { runOuter } from "../outer/outer.ts";
import type { RunOuterOptions } from "../outer/outer.ts";
import { buildSchedule, OUTER_TASK_IDS } from "../schedule/schedule.ts";
import {
  createDockerDriver,
  createDockerMountTempDir,
} from "../supervisor/docker.ts";
import type { SupervisorDockerDriver } from "../supervisor/docker.ts";
import type { MonotonicClock } from "../supervisor/supervisor.ts";
import {
  type BuildForcedTimeoutOuterOptionsInput,
  type ForcedTimeoutControlRow,
  LATE_WRITE_FILE,
  type L1ControlVerdict,
  type StageManifest,
} from "./stageTypes.ts";

const execFileAsync = promisify(execFile);
const FORCED_TIMEOUT_CONTROL_MS = 2_500 as const;
const LATE_WRITE_PROBE_MS = 350 as const;

const DETACHED_WRITER_CMD =
  'printf \'{"type":"session","id":"l1-timeout-control"}\\n{"type":"agent_start"}\\n\'; (while true; do printf x >> /run/m2/home/.magpie-l1-late-write; sleep 0.05; done) & sleep 300';

type RunForcedTimeoutInnerOptions = {
  repoRoot: string;
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  workRoot: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  probe: { beforeBytes: number; lateWrites: number };
};

/**
 * Creates a monotonic clock that caps long slot deadlines to `timeoutMs`
 * for the L1 forced-timeout detached-writer control.
 *
 * @param timeoutMs Maximum delay in milliseconds for forced-timeout timers.
 * @returns `MonotonicClock` compatible with `runSlot`.
 */
export function createForcedTimeoutClock(timeoutMs: number): MonotonicClock {
  return {
    nowNs: () => {
      return process.hrtime.bigint();
    },
    setTimer: (delayMs, callback) => {
      const capped = Math.max(0, Math.min(delayMs, timeoutMs));
      const handle = setTimeout(callback, capped);
      handle.unref();
      return {
        cancel: () => {
          clearTimeout(handle);
        },
      };
    },
  };
}

/**
 * Checks whether a forced-timeout control row has acceptable validity: either
 * fully valid, or invalid solely due to `accounting_incomplete` from the
 * synthetic detached-writer control issuing 0 LLM requests.
 */
function _hasAcceptableControlValidity(
  row: Readonly<ForcedTimeoutControlRow>,
): boolean {
  if (row.valid) {
    return (row.invalidationReasons?.length ?? 0) === 0;
  }
  const onlyNoLlmAccounting =
    row.invalidationReasons !== undefined &&
    row.invalidationReasons.length === 1 &&
    row.invalidationReasons[0] === "accounting_incomplete";
  const zeroLlmRequests =
    row.execution.requests?.status === "observed" &&
    row.execution.requests.value === 0;
  const cleanPiSignal =
    row.execution.coverage === "partial" &&
    (row.execution.turns === undefined ||
      (row.execution.turns.status === "observed" &&
        row.execution.turns.value === 0)) &&
    (row.execution.counterSource === undefined ||
      row.execution.counterSource === "none");
  const timeoutTerminal =
    row.execution.terminalReason === undefined ||
    row.execution.terminalReason === "supervisor_timeout" ||
    row.execution.terminalReason === "native_timeout";
  return (
    onlyNoLlmAccounting && zeroLlmRequests && cleanPiSignal && timeoutTerminal
  );
}

/**
 * Computes the post-stop late-write delta, returning `-1` when
 * `beforeBytes <= 0` (proving the detached writer never wrote) or when bytes
 * shrank/failed to read.
 *
 * @param beforeBytes Measured byte length right after stop confirmation.
 * @param afterBytes Measured byte length after the post-stop settle window.
 * @returns Non-negative late-write byte delta, or `-1` on invalid probe.
 */
export function getLateWriteDeltaFromByteCounts(
  beforeBytes: number,
  afterBytes: number,
): number {
  if (beforeBytes <= 0 || afterBytes < beforeBytes) {
    return -1;
  }
  return afterBytes - beforeBytes;
}

/**
 * Classifies the L1 forced-timeout detached-writer Harbor control outcome,
 * requiring real timeout, positive initial writes (`beforeBytes > 0`), zero
 * late writes, complete grade, `!timedPass`, and either `valid === true` or
 * the expected 0-LLM-request `accounting_incomplete` state for the control.
 *
 * @param options Attempt outcome, late-write delta, and optional `beforeBytes`.
 * @returns `{ ok: true }` only when all invariants hold.
 */
export function classifyForcedTimeoutControl(
  options: Readonly<{
    row: Readonly<ForcedTimeoutControlRow>;
    lateWrites: number;
    beforeBytes?: number;
  }>,
): L1ControlVerdict {
  const timedOut =
    options.row.execution.supervisorTimeout === true ||
    options.row.execution.nativeTimeout === true;
  const wroteBeforeStop =
    options.beforeBytes === undefined || options.beforeBytes > 0;
  if (
    !timedOut ||
    !_hasAcceptableControlValidity(options.row) ||
    !wroteBeforeStop ||
    options.lateWrites !== 0 ||
    !options.row.grade.complete ||
    options.row.grade.timedPass
  ) {
    return { ok: false, reason: "staging_failed" };
  }
  return { ok: true };
}

/** Measures byte length of `LATE_WRITE_FILE` inside `containerId`. */
async function _readLateWriteBytes(containerId: string): Promise<number> {
  const { stdout } = await execFileAsync("docker", [
    "exec",
    "-u",
    "10001:10001",
    containerId,
    "sh",
    "-c",
    `wc -c < "${LATE_WRITE_FILE}" 2>/dev/null || echo 0`,
  ]);
  const parsed = Number.parseInt(stdout.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : -1;
}

/** Wraps Docker driver to launch a detached writer and check late writes. */
function _createDetachedWriterControlDriver(
  baseDriver: Readonly<SupervisorDockerDriver>,
  probe: { beforeBytes: number; lateWrites: number },
): SupervisorDockerDriver {
  return {
    ...baseDriver,
    execInWorkerCgroup: (execOptions) => {
      return baseDriver.execInWorkerCgroup({
        ...execOptions,
        argv: ["/bin/sh", "-c", DETACHED_WRITER_CMD],
      });
    },
    killWorkerCgroup: async (containerId, cgroupName, timeoutMs) => {
      const result = await baseDriver.killWorkerCgroup(
        containerId,
        cgroupName,
        timeoutMs,
      );
      if (!result.confirmed) {
        return result;
      }
      const beforeBytes = await _readLateWriteBytes(containerId);
      await new Promise<void>((resolveWait) => {
        setTimeout(resolveWait, LATE_WRITE_PROBE_MS);
      });
      const afterBytes = await _readLateWriteBytes(containerId);
      probe.beforeBytes = beforeBytes;
      probe.lateWrites = getLateWriteDeltaFromByteCounts(
        beforeBytes,
        afterBytes,
      );
      await execFileAsync("docker", [
        "exec",
        "-u",
        "10001:10001",
        containerId,
        "rm",
        "-f",
        LATE_WRITE_FILE,
      ]).catch(() => {});
      return result;
    },
  };
}

/**
 * Extracts a verified workspace archive into a fresh `workspace` directory
 * under `workRoot` and enforces `0o755` permissions on the root directory so
 * unprivileged container UIDs can traverse `/opt/m2/workspace:ro`.
 *
 * @param options Host `workRoot` and verified archive path.
 * @returns Path to the extracted `workspace` directory.
 */
export async function extractVerifiedWorkspaceArchive(
  options: Readonly<{ workRoot: string; archivePath: string }>,
): Promise<string> {
  const destDir = join(options.workRoot, "workspace");
  await mkdir(destDir, { mode: 0o755 });
  await execFileAsync("tar", ["-xzf", options.archivePath, "-C", destDir]);
  await chmod(destDir, 0o755);
  return destDir;
}

/** Prepares offline Harbor `uvCacheDir` from override or staged tar. */
export async function prepareOfflineHarborUvCache(
  workRoot: string,
  inputsDir: string,
  manifest: Readonly<StageManifest>,
  overrideDir?: string,
): Promise<string> {
  if (overrideDir !== undefined) {
    return overrideDir;
  }
  const cacheDir = join(workRoot, "harbor-uv-cache");
  await mkdir(cacheDir, { mode: 0o700 });
  const archivePath = join(
    inputsDir,
    ...manifest.uvTools.harbor.file.split("/"),
  );
  await execFileAsync("tar", ["-xf", archivePath, "-C", cacheDir]);
  return cacheDir;
}

/**
 * Builds the `RunOuterOptions` used by the L1 forced-timeout detached-writer
 * Harbor control, forwarding optional host tool overrides (`toolPath`,
 * `dockerHost`, `dockerComposePluginPath`, and `uvPythonInstallDir`).
 *
 * @param options Slot, staged paths, manifest, probe, and host overrides.
 * @returns `RunOuterOptions` ready for `runOuter`.
 */
export function buildForcedTimeoutOuterOptions(
  options: Readonly<BuildForcedTimeoutOuterOptionsInput>,
): RunOuterOptions {
  const taskId = z.enum(OUTER_TASK_IDS).parse(options.slot.task);
  return {
    slot: options.slot,
    taskDir: join(options.inputsDir, "tasks", options.slot.task),
    jobs: options.jobsDir,
    repoRoot: options.repoRoot,
    uvCacheDir: options.uvCacheDir,
    uvPythonInstallDir: options.uvPythonInstallDir,
    toolPath: options.toolPath,
    dockerHost: options.dockerHost,
    dockerComposePluginPath: options.dockerComposePluginPath,
    taskImage: options.manifest.tasks[taskId].image.imageId,
    supervisorImage: options.manifest.runtime.supervisorImage.imageId,
    stagedRuntime: options.stagedRuntime,
    stagedNode: join(options.inputsDir, "runtime", "bin"),
    verifierReplayBundleDir: join(options.inputsDir, "verifier"),
    slotOptions: {
      clock: createForcedTimeoutClock(FORCED_TIMEOUT_CONTROL_MS),
      driver: _createDetachedWriterControlDriver(
        createDockerDriver(),
        options.probe,
      ),
      upstream: options.upstream,
    },
  };
}

/** Stages jobs dir, offline uv cache, and workspace for timeout trial. */
async function _stageForcedTimeoutWorkDir(
  options: Readonly<RunForcedTimeoutInnerOptions>,
): Promise<{ jobsDir: string; uvCacheDir: string; stagedRuntime: string }> {
  const jobsDir = join(options.workRoot, "jobs");
  const archivePath = join(
    options.inputsDir,
    ...options.manifest.runtime.workspaceArchivePath.split("/"),
  );
  const [, uvCacheDir, stagedRuntime] = await Promise.all([
    mkdir(jobsDir, { mode: 0o700 }),
    prepareOfflineHarborUvCache(
      options.workRoot,
      options.inputsDir,
      options.manifest,
      options.uvCacheDir,
    ),
    extractVerifiedWorkspaceArchive({
      workRoot: options.workRoot,
      archivePath,
    }),
  ]);
  return { jobsDir, uvCacheDir, stagedRuntime };
}

/** Executes the short-deadline detached-writer trial inside `workRoot`. */
async function _execForcedTimeoutControlTrial(
  options: Readonly<RunForcedTimeoutInnerOptions>,
): Promise<L1ControlVerdict> {
  const baseline = await verifyBaseline(options.repoRoot);
  const outerSlot = buildSchedule(baseline.commonId, {
    root: options.repoRoot,
  }).find((item) => {
    return item.tier === "outer";
  });
  if (outerSlot === undefined) {
    return { ok: false, reason: "staging_failed" };
  }
  const staged = await _stageForcedTimeoutWorkDir(options);
  const row = await runOuter(
    buildForcedTimeoutOuterOptions({
      slot: outerSlot,
      inputsDir: options.inputsDir,
      jobsDir: staged.jobsDir,
      repoRoot: options.repoRoot,
      uvCacheDir: staged.uvCacheDir,
      stagedRuntime: staged.stagedRuntime,
      manifest: options.manifest,
      probe: options.probe,
      upstream: options.upstream,
      toolPath: options.toolPath,
      dockerHost: options.dockerHost,
      dockerComposePluginPath: options.dockerComposePluginPath,
      uvPythonInstallDir: options.uvPythonInstallDir,
    }),
  );
  return classifyForcedTimeoutControl({
    row,
    lateWrites: options.probe.lateWrites,
    beforeBytes: options.probe.beforeBytes,
  });
}

/** Runs the forced-timeout detached-writer Harbor control via real Harbor. */
export async function runDefaultForcedTimeoutControl(options: {
  repoRoot: string;
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
}): Promise<L1ControlVerdict> {
  const workRoot = await createDockerMountTempDir("magpie-l1-timeout-");
  const probe = { beforeBytes: 0, lateWrites: -1 };
  try {
    return await _execForcedTimeoutControlTrial({
      ...options,
      workRoot,
      probe,
    });
  } catch {
    return { ok: false, reason: "staging_failed" };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}
