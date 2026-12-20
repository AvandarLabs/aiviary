import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../../baseline/baseline.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { buildSchedule, SCHEDULE_MODEL } from "../../schedule/schedule.ts";
import type { Slot } from "../../schedule/schedule.ts";
import type { RunSlotResult } from "../../supervisor/supervisor.ts";
import { runOuter } from "../outer.ts";
import type { OuterControlClientRequest } from "../outer.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");
export const OUTER_DIR = join(REPO_ROOT, "evals", "magpie", "outer");
export const JOB_YAML_PATH = join(OUTER_DIR, "job.yaml");
export const COMPOSE_YAML_PATH = join(OUTER_DIR, "compose.yaml");
export const COMMON_ID = "a".repeat(64);
export const CONFIG_ID = "b".repeat(64);
export const RUN_ID = "run-outer01";

/** Creates a canonical temporary directory for one outer test. */
export async function createOuterTempRoot(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "magpie-outer-test-")));
}

/** Returns the first scheduled outer slot (`constraints-scheduling`). */
export function firstOuterSlot(): Slot {
  const slot = buildSchedule(COMMON_ID, { root: REPO_ROOT }).find((item) => {
    return item.tier === "outer";
  });
  if (slot === undefined) {
    throw new Error("Expected at least one outer slot.");
  }
  return slot;
}

/** Builds a deterministic `RunSlotResult` for fake supervisor outer runs. */
export function makeFakeOuterSlotResult(options?: {
  exitCode?: number | null;
  supervisorTimeout?: boolean;
  coverage?: RunSlotResult["execution"]["coverage"];
  stopConfirmed?: boolean;
}): RunSlotResult {
  const exitCode = options?.exitCode ?? 0;
  const supervisorTimeout = options?.supervisorTimeout ?? false;
  return {
    execution: {
      exitCode,
      signal: supervisorTimeout ? "SIGKILL" : null,
      supervisorTimeout,
      nativeTimeout: false,
      terminalReason: supervisorTimeout
        ? "supervisor_timeout"
        : exitCode === 0
          ? "normal_stop"
          : "nonzero_exit",
      turns: { status: "observed", value: 2 },
      requestedCalls: { status: "observed", value: 2 },
      callStarts: { status: "observed", value: 2 },
      callFailures: { status: "observed", value: 0 },
      errors: { status: "observed", value: 0 },
      guardEvents: { status: "observed", value: 0 },
      editEvents: { status: "observed", value: 1 },
      compactionEvents: { status: "observed", value: 0 },
      requests: { status: "observed", value: 2 },
      firstPromptTokens: { status: "observed", value: 300 },
      inputTokens: { status: "observed", value: 600 },
      cacheReadTokens: { status: "observed", value: 100 },
      cacheWriteTokens: { status: "observed", value: 0 },
      outputTokens: { status: "observed", value: 80 },
      interruptedRequests: {
        status: "observed",
        value: supervisorTimeout ? 1 : 0,
      },
      drainedRequests: {
        status: "observed",
        value: supervisorTimeout ? 1 : 0,
      },
      deliveredBytes: { status: "observed", value: 1024 },
      counterSource: "relay_and_pi",
      coverage: options?.coverage ?? "complete",
    },
    initial: undefined,
    elapsedMs: supervisorTimeout ? 1_200_000 : 12_500,
    terminationLatencyMs: 35,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T00:00:00.000Z",
    stopConfirmed: options?.stopConfirmed ?? true,
    failureReasons: [],
  };
}

/** Creates a minimal staged outer task directory with instruction/tests. */
export async function createFakeTaskDir(
  root: string,
  taskName: string,
): Promise<{
  taskDir: string;
  instruction: string;
  instructionSha256: string;
}> {
  const taskDir = join(root, "tasks", taskName);
  await mkdir(join(taskDir, "tests"), { recursive: true, mode: 0o755 });
  await mkdir(join(taskDir, "environment"), { recursive: true, mode: 0o755 });
  const instruction = `Solve ${taskName} without touching network.\n`;
  await writeFile(join(taskDir, "instruction.md"), instruction, {
    mode: 0o644,
  });
  await writeFile(join(taskDir, "tests", "test.sh"), "#!/bin/sh\npytest\n", {
    mode: 0o755,
  });
  await writeFile(
    join(taskDir, "environment", "Dockerfile"),
    "FROM debian:bookworm-slim\n",
    { mode: 0o644 },
  );
  return {
    taskDir,
    instruction,
    instructionSha256: sha256Hex(instruction),
  };
}

/** Writes native Harbor trial files (`result.json`, `reward.txt`, logs). */
export async function writeHarborTrialOutputs(options: {
  jobsDir: string;
  jobName: string;
  taskName: string;
  arm?: Slot["arm"];
  reward?: string | null;
  exceptionType?: string | null;
  pytestSummary?: string;
  ctrf?: Record<string, unknown>;
}): Promise<string> {
  const trialDir = join(
    options.jobsDir,
    options.jobName,
    `${options.taskName}__trial01`,
  );
  const verifierDir = join(trialDir, "verifier");
  await mkdir(verifierDir, { recursive: true, mode: 0o700 });
  if (options.reward !== null && options.reward !== undefined) {
    await writeFile(join(verifierDir, "reward.txt"), `${options.reward}\n`, {
      mode: 0o600,
    });
  }
  if (options.pytestSummary !== undefined) {
    await writeFile(
      join(verifierDir, "test-stdout.txt"),
      options.pytestSummary,
      { mode: 0o600 },
    );
  }
  if (options.ctrf !== undefined) {
    await writeFile(
      join(verifierDir, "ctrf.json"),
      JSON.stringify(options.ctrf),
      { mode: 0o600 },
    );
  }
  const numericReward =
    options.reward === null || options.reward === undefined
      ? null
      : Number(options.reward);
  const inferredArm: Slot["arm"] =
    options.arm ??
    (options.jobName.endsWith("-magpie-legacy") ? "magpie-legacy" : "bare-pi");
  const trialResult = {
    schema_version: 2,
    id: "trial-0001",
    task_name: options.taskName,
    trial_name: `${options.taskName}__trial01`,
    started_at: "2026-12-19T00:00:00.000Z",
    finished_at: "2026-12-19T00:01:00.000Z",
    agent_info: { name: "magpie-harbor", version: "0.1.0" },
    config: {
      agent: {
        import_path: "magpie_harbor:MagpieAgent",
        model_name: SCHEDULE_MODEL,
        kwargs: { arm: inferredArm },
      },
    },
    verifier_result:
      numericReward === null ? null : { rewards: { reward: numericReward } },
    exception_info:
      options.exceptionType === null || options.exceptionType === undefined
        ? null
        : {
            exception_type: options.exceptionType,
            exception_message: "timed out",
            exception_traceback: "",
          },
  };
  await writeFile(
    join(trialDir, "result.json"),
    JSON.stringify(trialResult, undefined, 2),
    { mode: 0o600 },
  );
  return trialDir;
}

/** Sends a JSON control message over Unix socket to test adapter protocol. */
export function sendControl(
  socketPath: string,
  payload: OuterControlClientRequest,
): Promise<{ accepted: boolean; reason?: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    let responseBuffer = "";
    socket.once("error", rejectPromise);
    socket.once("connect", () => {
      socket.end(`${JSON.stringify(payload)}\n`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      responseBuffer += chunk.toString("utf8");
    });
    socket.once("end", () => {
      resolvePromise(
        JSON.parse(responseBuffer) as { accepted: boolean; reason?: string },
      );
    });
  });
}

/** Options for running one verifier stdout/CTRF reconciliation trial case. */
export type OuterVerifierTestCaseOptions = {
  tempRoot: string;
  slot: Readonly<Slot>;
  taskDir: string;
  instructionSha256: string;
  name: string;
  stdoutText: string;
  ctrf?: Record<string, unknown>;
};

/** Runs one outer trial case with custom verifier stdout and optional CTRF. */
export async function runOuterVerifierTestCase(
  options: Readonly<OuterVerifierTestCaseOptions>,
): Promise<Attempt> {
  const jobsDir = join(options.tempRoot, `jobs-${options.name}`);
  await mkdir(jobsDir, { mode: 0o700 });
  return runOuter({
    slot: options.slot,
    taskDir: options.taskDir,
    jobs: jobsDir,
    campaignId: RUN_ID,
    configId: CONFIG_ID,
    repoRoot: REPO_ROOT,
    executeSlot: async () => {
      return makeFakeOuterSlotResult();
    },
    runProcess: async (invocation) => {
      const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
      const controlBase = {
        token: invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "",
        arm: options.slot.arm,
        model: options.slot.model,
        containerId: `ctr-${options.name}`,
      };
      await sendControl(socketPath, { op: "setup", ...controlBase });
      await sendControl(socketPath, {
        op: "run",
        ...controlBase,
        instructionSha256: options.instructionSha256,
        startNs: String(process.hrtime.bigint()),
      });
      const jobName =
        invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
      await writeHarborTrialOutputs({
        jobsDir,
        jobName,
        taskName: options.slot.task,
        reward: "1",
        pytestSummary: options.stdoutText,
        ctrf: options.ctrf,
      });
      return { exitCode: 0, signal: null, stdout: "", stderr: "" };
    },
  });
}
