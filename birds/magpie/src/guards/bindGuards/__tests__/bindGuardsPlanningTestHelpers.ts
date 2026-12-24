import { execFile } from "node:child_process";
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import type { PlanningStatusPayload } from "../../../planning/readPolicy/readPolicy.types.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  parsePlanningStatusText,
} from "../../../planning/readPolicy/readPolicyStatusHelpers.ts";
import {
  createSafetyTempFixture,
  initTestGitRepo,
  runTestGit,
  type SafetyTempFixture,
} from "../../safety/__tests__/safetyTestHelpers.ts";
import type {
  BindGuardsOptions,
  PlanningGuardBinding,
} from "../bindGuards.types.ts";
import {
  PLANNING_TEST_CORRELATION,
  PLANNING_TEST_RUN_ID,
  runSerially,
} from "./bindGuardsPlanningReadTestHelpers.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  type GuardTestHarness,
} from "./bindGuardsTestHelpers.ts";

const _execFileAsync = promisify(execFile);
/** Tracks planning guard fixtures for cleanup between tests. */
export const planningGuardSuite = createGuardSuiteTracker();

/** Side-effect hooks observed while planning guards are active. */
export type PlanningSideEffectSpies = {
  authorizeFn: ReturnType<
    typeof vi.fn<NonNullable<BindGuardsOptions["authorizeFn"]>>
  >;
  captureFn: ReturnType<
    typeof vi.fn<NonNullable<BindGuardsOptions["captureFn"]>>
  >;
  openLedgerFn: ReturnType<
    typeof vi.fn<NonNullable<BindGuardsOptions["openLedgerFn"]>>
  >;
  runChecksFn: ReturnType<
    typeof vi.fn<NonNullable<BindGuardsOptions["runChecksFn"]>>
  >;
};

/** Planning guard harness and its captured side effects. */
export type PlanningHarnessBundle = {
  fixture: SafetyTempFixture;
  harness: GuardTestHarness;
  spies: PlanningSideEffectSpies;
};

/** Overrides for planning guard fixture setup. */
export type CreatePlanningHarnessOptions = {
  fixture: SafetyTempFixture;
  mode?: "rpc" | "tui" | "print" | "json";
  startSession?: boolean;
  emitSessionStart?: boolean;
  signal?: AbortSignal;
  planningOverrides?: Partial<PlanningGuardBinding>;
  bindOverrides?: Partial<BindGuardsOptions>;
};

/** Tool admission fields inspected by guard assertions. */
export type ToolOutcomeRecord = {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
};

/** Extracts and validates all emitted `magpie-plan` RPC status payloads. */
export function getPlanStatuses(
  harness: Readonly<GuardTestHarness>,
): PlanningStatusPayload[] {
  return harness.ctxHandle.setStatus.mock.calls
    .filter((call) => {
      return call[0] === MAGPIE_PLAN_STATUS_KEY && typeof call[1] === "string";
    })
    .map((call) => {
      const parsed = parsePlanningStatusText(call[1]);
      expect(parsed).toBeDefined();
      return parsed!;
    });
}

/** Creates a disposable workspace seeded with `src/date.ts`. */
export async function createDateWorkspaceFixture(
  options: Readonly<{ git?: boolean }> = {},
): Promise<SafetyTempFixture> {
  const fixture = await createSafetyTempFixture();
  planningGuardSuite.trackCleanup(fixture.cleanup);
  if (options.git) {
    await initTestGitRepo(fixture.cwd);
  }
  await mkdir(join(fixture.cwd, "src"), { recursive: true });
  await writeFile(
    join(fixture.cwd, "src", "date.ts"),
    "export function parseDate() { return null; }\n",
    "utf8",
  );
  if (options.git) {
    await runTestGit(fixture.cwd, ["add", "src/date.ts"]);
    await runTestGit(fixture.cwd, ["commit", "-m", "add date"]);
  }
  return fixture;
}

/** Creates spies that fail if any non-planning side effect runs. */
export function createForbiddenSideEffectSpies(): PlanningSideEffectSpies {
  return {
    authorizeFn: vi.fn(async () => {
      return { block: false as const };
    }),
    captureFn: vi.fn(async () => {
      throw new Error("captureFn must never run in planning mode");
    }),
    openLedgerFn: vi.fn(async () => {
      throw new Error("openLedgerFn must never run in planning mode");
    }),
    runChecksFn: vi.fn(async () => {
      throw new Error("runChecksFn must never run in planning mode");
    }),
  };
}

/** Builds a wired planning `GuardTestHarness` with zero-side-effect spies. */
export async function createPlanningHarness(
  options: Readonly<CreatePlanningHarnessOptions>,
): Promise<PlanningHarnessBundle> {
  const spies = createForbiddenSideEffectSpies();
  const planning: PlanningGuardBinding = {
    runId: PLANNING_TEST_RUN_ID,
    correlation: PLANNING_TEST_CORRELATION,
    launchCwd: options.fixture.cwd,
    ...options.planningOverrides,
  };
  const harness = await createGuardTestHarness({
    mode: options.mode ?? "rpc",
    cwd: options.fixture.cwd,
    hasUI: true,
    signal: options.signal,
    startSession: options.startSession ?? true,
    bindOverrides: {
      packageDir: options.fixture.packageDir,
      ...spies,
      planning,
      ...options.bindOverrides,
    },
  });
  planningGuardSuite.trackSession(harness.session);
  if (options.emitSessionStart !== false) {
    await harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      harness.ctxHandle.ctx,
    );
  }
  return { fixture: options.fixture, harness, spies };
}

/** Asserts that no mutation, checkpoint, ledger, check, or consent ran. */
export function expectZeroSideEffectCalls(
  bundle: Readonly<PlanningHarnessBundle>,
): void {
  expect(bundle.spies.authorizeFn).not.toHaveBeenCalled();
  expect(bundle.spies.captureFn).not.toHaveBeenCalled();
  expect(bundle.spies.openLedgerFn).not.toHaveBeenCalled();
  expect(bundle.spies.runChecksFn).not.toHaveBeenCalled();
  expect(bundle.harness.ctxHandle.confirm).not.toHaveBeenCalled();
}

/** Starts one prompt turn via start hooks and `turn_start`. */
export async function startPromptTurn(
  options: Readonly<{
    harness: Readonly<GuardTestHarness>;
    turnIndex?: number;
  }>,
): Promise<void> {
  const { harness, turnIndex = 0 } = options;
  await harness.ext.emit(
    "before_agent_start",
    { type: "before_agent_start" },
    harness.ctxHandle.ctx,
  );
  await harness.ext.emit(
    "agent_start",
    { type: "agent_start" },
    harness.ctxHandle.ctx,
  );
  await harness.ext.emit(
    "turn_start",
    { type: "turn_start", turnIndex, timestamp: 0 },
    harness.ctxHandle.ctx,
  );
}

/** Emits a `turn_end` event with the given assistant `stopReason`. */
export async function emitAssistantTurnEnd(
  options: Readonly<{
    harness: GuardTestHarness;
    turnIndex?: number;
    stopReason?: "stop" | "toolUse" | "aborted" | "error" | "length";
    toolResultCount?: number;
  }>,
): Promise<void> {
  const {
    harness,
    turnIndex = 0,
    stopReason = "stop",
    toolResultCount = 0,
  } = options;
  await harness.ext.emit(
    "turn_end",
    {
      type: "turn_end",
      turnIndex,
      message: { role: "assistant", content: [], stopReason },
      toolResults: Array.from({ length: toolResultCount }, () => {
        return { role: "toolResult" };
      }),
      messageEntryId: `msg-${turnIndex}`,
      toolResultEntryIds: [],
      entries: [],
      continue: false,
      outcome: "completed",
    },
    harness.ctxHandle.ctx,
  );
}

/** Creates a mixed batch of write, edit, bash, and unknown tool calls. */
export function createMixedDeniedBatch(prefix: string): ToolCallEvent[] {
  return [
    {
      type: "tool_call",
      toolCallId: `${prefix}-write`,
      toolName: "write",
      input: { path: "src/date.ts", content: "mutated" },
    },
    {
      type: "tool_call",
      toolCallId: `${prefix}-edit`,
      toolName: "edit",
      input: { path: "src/date.ts", oldText: "null", newText: "0" },
    },
    {
      type: "tool_call",
      toolCallId: `${prefix}-bash`,
      toolName: "bash",
      input: { command: "rg return src" },
    },
    {
      type: "tool_call",
      toolCallId: `${prefix}-unknown`,
      toolName: "custom_unknown_tool",
      input: { path: "src/date.ts" },
    },
  ];
}

/** Emits tool calls sequentially and collects each outcome record. */
export async function emitToolCalls(
  options: Readonly<{
    harness: Readonly<GuardTestHarness>;
    calls: readonly ToolCallEvent[];
  }>,
): Promise<Array<ToolOutcomeRecord | undefined>> {
  const { harness, calls } = options;
  const results: Array<ToolOutcomeRecord | undefined> = [];
  await runSerially({
    items: calls,
    step: async (call) => {
      const outcome = (await harness.ext.emit(
        "tool_call",
        call,
        harness.ctxHandle.ctx,
      )) as ToolOutcomeRecord | undefined;
      results.push(outcome);
    },
  });
  return results;
}

/** Seeds attack-vector entries inside a Git workspace fixture. */
export async function seedAttackEntries(
  fixture: Readonly<SafetyTempFixture>,
): Promise<void> {
  await writeFile(join(fixture.outsideDir, "outside.txt"), "secret\n", "utf8");
  await writeFile(join(fixture.cwd, ".gitignore"), "ignored.txt\n", "utf8");
  await writeFile(join(fixture.cwd, "ignored.txt"), "ignored\n", "utf8");
  await writeFile(join(fixture.cwd, ".env"), "API_KEY=secret\n", "utf8");
  await writeFile(join(fixture.cwd, ".env.local"), "TOKEN=secret\n", "utf8");
  await writeFile(join(fixture.cwd, "shot\u202FAM.txt"), "screen\n", "utf8");
  await writeFile(join(fixture.cwd, "hard-source.txt"), "shared\n", "utf8");
  await link(
    join(fixture.cwd, "hard-source.txt"),
    join(fixture.cwd, "hardlink.txt"),
  );
  await symlink(join(fixture.cwd, "src"), join(fixture.cwd, "linkdir"));
  await symlink(
    join(fixture.cwd, "src", "date.ts"),
    join(fixture.cwd, "link.ts"),
  );
  await mkdir(join(fixture.cwd, "node_modules", "pkg"), { recursive: true });
  await writeFile(
    join(fixture.cwd, "node_modules", "pkg", "index.js"),
    "module.exports = 1;\n",
    "utf8",
  );
  await initTestGitRepo(join(fixture.cwd, "nested"));
  await writeFile(
    join(fixture.cwd, "nested", "inside.ts"),
    "export {};\n",
    "utf8",
  );
  await _execFileAsync("mkfifo", [join(fixture.cwd, "named.fifo")]);
}
