import { lstat, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { sha256Hex } from "../../baseline/baseline.ts";
import type { RunOuterOptions } from "../../outer/outer.ts";
import { makeSiblingRuntimeDirFromOut } from "../recovery.ts";
import { obs } from "./campaignTestHelpers.ts";

/** Sends one JSON-line request over the outer control Unix socket. */
export function sendOuterControl(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    let buffer = "";
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.end(`${JSON.stringify(payload)}\n`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
    });
    socket.once("end", () => {
      resolvePromise(JSON.parse(buffer) as Record<string, unknown>);
    });
  });
}

/** Returns true when `filePath` currently exists on disk. */
export function pathExistsOnDisk(filePath: string): Promise<boolean> {
  return lstat(filePath)
    .then(() => {
      return true;
    })
    .catch(() => {
      return false;
    });
}

/** Seeds a staged outer task fixture and returns its instruction SHA-256. */
export async function seedOuterTaskCache(
  outDir: string,
  runId: string,
): Promise<{ instructionSha: string }> {
  const stagedDir = join(makeSiblingRuntimeDirFromOut(outDir), "staged");
  const taskDir = join(stagedDir, "tasks", "constraints-scheduling");
  await mkdir(join(taskDir, "tests"), { recursive: true, mode: 0o755 });
  await mkdir(join(taskDir, "environment"), { recursive: true, mode: 0o755 });
  const instructionText = "Schedule meetings without conflicts.\n";
  const testPyText = "def test_ok():\n    assert True\n";
  await writeFile(join(taskDir, "instruction.md"), instructionText, {
    mode: 0o644,
  });
  await writeFile(join(taskDir, "tests", "test_outputs.py"), testPyText, {
    mode: 0o644,
  });
  const instructionSha = sha256Hex(Buffer.from(instructionText, "utf8"));
  await writeFile(
    join(stagedDir, "cache-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runId,
        entries: {
          "tasks/constraints-scheduling/instruction.md": {
            sha256: instructionSha,
            bytes: Buffer.byteLength(instructionText, "utf8"),
            mode: 0o644,
          },
          "tasks/constraints-scheduling/tests/test_outputs.py": {
            sha256: sha256Hex(Buffer.from(testPyText, "utf8")),
            bytes: Buffer.byteLength(testPyText, "utf8"),
            mode: 0o644,
          },
        },
      },
      undefined,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return { instructionSha };
}

/** Builds a synthetic `executeSlot` result with `stopConfirmed: false`. */
export function makeUnconfirmedSlotResult(): Awaited<
  ReturnType<NonNullable<RunOuterOptions["executeSlot"]>>
> {
  return {
    execution: {
      exitCode: 0,
      signal: null,
      supervisorTimeout: false,
      nativeTimeout: false,
      terminalReason: "normal_stop" as const,
      turns: obs(2),
      requestedCalls: obs(2),
      callStarts: obs(2),
      callFailures: obs(0),
      errors: obs(0),
      guardEvents: obs(0),
      editEvents: obs(1),
      compactionEvents: obs(0),
      requests: obs(2),
      firstPromptTokens: obs(300),
      inputTokens: obs(600),
      cacheReadTokens: obs(100),
      cacheWriteTokens: obs(0),
      outputTokens: obs(80),
      interruptedRequests: obs(0),
      drainedRequests: obs(0),
      deliveredBytes: obs(1024),
      counterSource: "relay_and_pi" as const,
      coverage: "complete" as const,
    },
    initial: undefined,
    elapsedMs: 1_500,
    terminationLatencyMs: 25,
    warmState: "warm" as const,
    reloaded: false,
    startedAtUtc: "2026-12-19T12:00:00.000Z",
    stopConfirmed: false,
    failureReasons: [],
  };
}

/** Writes a synthetic Harbor trial `result.json` for unconfirmed stop. */
export async function writeUnconfirmedHarborTrial(
  outerOpts: Readonly<RunOuterOptions>,
  jobName: string,
): Promise<void> {
  const trialDir = join(outerOpts.jobs, jobName, "trial-001");
  await mkdir(join(trialDir, "verifier"), { recursive: true });
  await writeFile(
    join(trialDir, "result.json"),
    `${JSON.stringify({
      task_name: outerOpts.slot.task,
      finished_at: "2026-12-19T12:01:00.000Z",
      agent_info: { name: "magpie-harbor" },
      config: {
        agent: {
          model_name: outerOpts.slot.model,
          kwargs: { arm: outerOpts.slot.arm },
        },
      },
      verifier_result: null,
      exception_info: { exception_type: "MagpieStopUnconfirmedError" },
    })}\n`,
    "utf8",
  );
}
