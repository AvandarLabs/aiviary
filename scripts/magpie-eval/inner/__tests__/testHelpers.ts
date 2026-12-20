import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyYaml } from "yaml";
import { buildSchedule } from "../../schedule/schedule.ts";
import type { Slot } from "../../schedule/schedule.ts";
import type { RunSlotResult } from "../../supervisor/supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute repository root path for loading inner eval fixtures. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Deterministic common ID used in inner schedule test cases. */
export const COMMON_ID = "a".repeat(64);

/** Deterministic config ID used in inner schedule test cases. */
export const CONFIG_ID = "b".repeat(64);

/** Deterministic campaign ID used in inner test cases. */
export const RUN_ID = "run-inner01";

/** Returns the first scheduled inner slot (`inclusive-date-filter`). */
export function firstInnerSlot(): Slot {
  const slot = buildSchedule(COMMON_ID, { root: REPO_ROOT }).find((item) => {
    return item.tier === "inner";
  });
  if (slot === undefined) {
    throw new Error("Expected at least one inner slot.");
  }
  return slot;
}

/** Builds deterministic observed execution counters for fake runs. */
function _makeObservedExecution(
  exitCode: number | null,
  supervisorTimeout: boolean,
  terminalReason: RunSlotResult["execution"]["terminalReason"],
  coverage: RunSlotResult["execution"]["coverage"],
): RunSlotResult["execution"] {
  const observed = (value: number) => {
    return { status: "observed" as const, value };
  };
  return {
    exitCode,
    signal: null,
    supervisorTimeout,
    nativeTimeout: false,
    terminalReason,
    turns: observed(1),
    requestedCalls: observed(1),
    callStarts: observed(1),
    callFailures: observed(0),
    errors: observed(0),
    guardEvents: observed(0),
    editEvents: observed(1),
    compactionEvents: observed(0),
    requests: observed(1),
    firstPromptTokens: observed(120),
    inputTokens: observed(120),
    cacheReadTokens: observed(0),
    cacheWriteTokens: observed(0),
    outputTokens: observed(30),
    interruptedRequests: observed(0),
    drainedRequests: observed(0),
    deliveredBytes: observed(512),
    counterSource: "relay_and_pi",
    coverage,
  };
}

/** Builds a deterministic complete `RunSlotResult` for fake supervisor runs. */
export function makeFakeSlotResult(options?: {
  exitCode?: number | null;
  supervisorTimeout?: boolean;
  terminalReason?: RunSlotResult["execution"]["terminalReason"];
  coverage?: RunSlotResult["execution"]["coverage"];
  stopConfirmed?: boolean;
}): RunSlotResult {
  const exitCode = options?.exitCode ?? 0;
  const supervisorTimeout = options?.supervisorTimeout ?? false;
  const terminalReason =
    options?.terminalReason ??
    (supervisorTimeout
      ? "supervisor_timeout"
      : exitCode === 0
        ? "normal_stop"
        : "nonzero_exit");
  return {
    execution: _makeObservedExecution(
      exitCode,
      supervisorTimeout,
      terminalReason,
      options?.coverage ?? "complete",
    ),
    initial: undefined,
    elapsedMs: supervisorTimeout ? 300_000 : 1_250,
    terminationLatencyMs: 12,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T00:00:00.000Z",
    stopConfirmed: options?.stopConfirmed ?? true,
    failureReasons: [],
  };
}

/** Creates a fake smevals run directory matching smevals namespace layout. */
export async function createSmevalsRunDir(
  runsDir: string,
  slot: Readonly<Slot>,
  stamp = "2026-12-19T00-00-00Z",
): Promise<string> {
  const dir = join(
    runsDir,
    "magpie-m2-inner",
    slot.task,
    slot.arm,
    "ollama-inkling-2-mini-128k",
    stamp,
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Writes a realistic `run.yaml` and optional `grades/default/grade.yaml`. */
export async function writeNativeRecords(options: {
  runDir: string;
  slot: Readonly<Slot>;
  prompt: string;
  runnerExitCode: number;
  outputText: string;
  gradeRecord?: Record<string, unknown>;
}): Promise<void> {
  await writeFile(join(options.runDir, "output.txt"), options.outputText, {
    mode: 0o600,
  });
  await writeFile(
    join(options.runDir, "run.yaml"),
    stringifyYaml({
      task: {
        name: options.slot.task,
        fixture: options.slot.task,
        prompt: options.prompt,
      },
      config: {
        name: options.slot.arm,
        runner: `../runners/${options.slot.arm}.mjs`,
        model: options.slot.model,
      },
      started: "2026-12-19T00:00:00+00:00",
      duration_seconds: 1.25,
      exit_code: options.runnerExitCode,
    }),
    { mode: 0o600 },
  );
  if (options.gradeRecord !== undefined) {
    const gradeDir = join(options.runDir, "grades", "default");
    await mkdir(gradeDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(gradeDir, "grade.yaml"),
      stringifyYaml(options.gradeRecord),
      { mode: 0o600 },
    );
  }
}
