import { execFile } from "node:child_process";
import {
  link,
  mkdir,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAGPIE_PLAN_STATUS_KEY,
  parsePlanningStatusText,
  type PlanningStatusPayload,
} from "../../../planning/readPolicy.ts";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { enumerateDetailed } from "../../checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import {
  createSafetyTempFixture,
  initTestGitRepo,
  runTestGit,
  type SafetyTempFixture,
} from "../../safety/__tests__/safetyTestHelpers.ts";
import { makeWorkspacePathFromInput } from "../../safety/workspacePathHelpers/workspacePathHelpers.ts";
import { bindGuards } from "../bindGuards.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  WALL_BUDGET_MS,
  type BindGuardsOptions,
  type PlanningGuardBinding,
} from "../bindGuards.types.ts";
import {
  createGuardSuiteTracker,
  createGuardTestExtension,
  createGuardTestHarness,
  createReadyGuardSession,
  emitTurnWithTools,
  makeReadToolCallFromPath,
  type GuardTestHarness,
} from "./bindGuardsTestHelpers.ts";

const _execFileAsync = promisify(execFile);
const _RUN_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const _CORRELATION = "0123456789abcdef0123456789abcdef";

const suite = createGuardSuiteTracker();

afterEach(async () => {
  await suite.cleanupAll();
});

type PlanningSideEffectSpies = {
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

type PlanningHarnessBundle = {
  fixture: SafetyTempFixture;
  harness: GuardTestHarness;
  spies: PlanningSideEffectSpies;
};

type CreatePlanningHarnessOptions = {
  fixture: SafetyTempFixture;
  mode?: "rpc" | "tui" | "print" | "json";
  startSession?: boolean;
  emitSessionStart?: boolean;
  signal?: AbortSignal;
  planningOverrides?: Partial<PlanningGuardBinding>;
  bindOverrides?: Partial<BindGuardsOptions>;
};

type ToolOutcomeRecord = {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
};

/** Runs an async callback serially over `items` in order. */
async function _runSerially<TItem>(
  items: readonly TItem[],
  step: (item: TItem, index: number) => Promise<void>,
): Promise<void> {
  await items.reduce<Promise<void>>(async (previous, item, index) => {
    await previous;
    await step(item, index);
  }, Promise.resolve());
}

/** Extracts and validates all emitted `magpie-plan` RPC status payloads. */
function _getPlanStatuses(
  harness: Readonly<GuardTestHarness>,
): PlanningStatusPayload[] {
  return harness.ctxHandle.setStatus.mock.calls
    .filter((call) => {
      return call[0] === MAGPIE_PLAN_STATUS_KEY && typeof call[1] === "string";
    })
    .map((call) => {
      const parsed = parsePlanningStatusText(call[1]);
      expect(parsed).toBeDefined();
      return parsed as PlanningStatusPayload;
    });
}

/** Creates a disposable workspace seeded with `src/date.ts`. */
async function _createDateWorkspaceFixture(
  options: Readonly<{ git?: boolean }> = {},
): Promise<SafetyTempFixture> {
  const fixture = await createSafetyTempFixture();
  suite.trackCleanup(fixture.cleanup);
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
function _createForbiddenSideEffectSpies(): PlanningSideEffectSpies {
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
async function _createPlanningHarness(
  options: Readonly<CreatePlanningHarnessOptions>,
): Promise<PlanningHarnessBundle> {
  const spies = _createForbiddenSideEffectSpies();
  const planning: PlanningGuardBinding = {
    runId: _RUN_ID,
    correlation: _CORRELATION,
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
  suite.trackSession(harness.session);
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
function _expectZeroSideEffectCalls(
  bundle: Readonly<PlanningHarnessBundle>,
): void {
  expect(bundle.spies.authorizeFn).not.toHaveBeenCalled();
  expect(bundle.spies.captureFn).not.toHaveBeenCalled();
  expect(bundle.spies.openLedgerFn).not.toHaveBeenCalled();
  expect(bundle.spies.runChecksFn).not.toHaveBeenCalled();
  expect(bundle.harness.ctxHandle.confirm).not.toHaveBeenCalled();
}

/** Starts one prompt turn via start hooks and `turn_start`. */
async function _startPromptTurn(
  harness: Readonly<GuardTestHarness>,
  turnIndex = 0,
): Promise<void> {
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
async function _emitAssistantTurnEnd(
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
function _createMixedDeniedBatch(prefix: string): ToolCallEvent[] {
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
async function _emitToolCalls(
  harness: Readonly<GuardTestHarness>,
  calls: readonly ToolCallEvent[],
): Promise<Array<ToolOutcomeRecord | undefined>> {
  const results: Array<ToolOutcomeRecord | undefined> = [];
  await _runSerially(calls, async (call) => {
    const outcome = (await harness.ext.emit(
      "tool_call",
      call,
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    results.push(outcome);
  });
  return results;
}

/** Seeds attack-vector entries inside a Git workspace fixture. */
async function _seedAttackEntries(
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

describe("bindGuards planning read-only policy and settlement", () => {
  it("blocks mixed write/edit/bash/unknown across prompts and continuations while allowing eligible stock reads with zero side-effect calls", async () => {
    const fixture = await _createDateWorkspaceFixture({ git: true });
    const bundle = await _createPlanningHarness({ fixture });
    const { harness } = bundle;

    expect(_getPlanStatuses(harness)).toEqual([
      {
        version: 1,
        phase: "ready",
        runId: _RUN_ID,
        correlation: _CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 0,
      },
    ]);

    await _startPromptTurn(harness, 0);
    const blocked1 = await _emitToolCalls(
      harness,
      _createMixedDeniedBatch("p1"),
    );
    expect(
      blocked1.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true, true, true]);

    const vccAndSearch = await _emitToolCalls(harness, [
      {
        type: "tool_call",
        toolCallId: "p1-vcc",
        toolName: "vcc_recall",
        input: { query: "date" },
      },
      {
        type: "tool_call",
        toolCallId: "p1-grep",
        toolName: "bash",
        input: { command: "grep -rn null src" },
      },
    ]);
    expect(
      vccAndSearch.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true]);

    const readCall = {
      type: "tool_call" as const,
      toolCallId: "p1-read-1",
      toolName: "read" as const,
      input: { path: "src/date.ts", offset: 1, limit: 1 },
    };
    const readSnapshot = structuredClone(readCall.input);
    expect(
      await harness.ext.emit("tool_call", readCall, harness.ctxHandle.ctx),
    ).toBeUndefined();
    expect(readCall.input).toEqual(readSnapshot);

    // Continuation within prompt 1 keeps read-only policy active and ordinal 1.
    await harness.ext.emit(
      "agent_end",
      { type: "agent_end", messages: [] },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 1, timestamp: 0 },
      harness.ctxHandle.ctx,
    );
    const blockedCont = await _emitToolCalls(
      harness,
      _createMixedDeniedBatch("p1-cont"),
    );
    expect(
      blockedCont.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true, true, true]);
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("p1-cont-read", "src/date.ts"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await _emitAssistantTurnEnd({ harness, turnIndex: 1, stopReason: "stop" });
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );

    // Second prompt stays read-only and advances promptOrdinal to 2.
    await _startPromptTurn(harness, 0);
    const blocked2 = await _emitToolCalls(
      harness,
      _createMixedDeniedBatch("p2"),
    );
    expect(
      blocked2.map((result) => {
        return result?.block;
      }),
    ).toEqual([true, true, true, true]);
    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("p2-read", "src/date.ts"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await _emitAssistantTurnEnd({ harness, turnIndex: 0, stopReason: "stop" });
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      harness.ctxHandle.ctx,
    );

    expect(_getPlanStatuses(harness)).toEqual([
      {
        version: 1,
        phase: "ready",
        runId: _RUN_ID,
        correlation: _CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 0,
      },
      {
        version: 1,
        phase: "settled",
        runId: _RUN_ID,
        correlation: _CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 1,
      },
      {
        version: 1,
        phase: "settled",
        runId: _RUN_ID,
        correlation: _CORRELATION,
        cwd: fixture.cwd,
        promptOrdinal: 2,
      },
    ]);
    _expectZeroSideEffectCalls(bundle);
  });

  it("blocks invalid paging, path aliases, links, directories, FIFO, ignored files, nested repos, dependencies, .env, and Git data", async () => {
    const fixture = await _createDateWorkspaceFixture({ git: true });
    await _seedAttackEntries(fixture);
    const bundle = await _createPlanningHarness({ fixture });
    const { harness } = bundle;
    await _startPromptTurn(harness, 0);

    const deniedPaths = [
      "../outside/outside.txt",
      "src/../src/date.ts",
      join(fixture.cwd, "src", "date.ts"),
      "/etc/passwd",
      "@src/date.ts",
      "src/\u00A0date.ts",
      "shot\u202FAM.txt",
      "shot AM.txt",
      "SRC/date.ts",
      "src/Date.ts",
      `file://${join(fixture.cwd, "src", "date.ts")}`,
      "~",
      "~/src/date.ts",
      "linkdir/date.ts",
      "link.ts",
      "hardlink.txt",
      "hard-source.txt",
      "src",
      ".",
      "named.fifo",
      "ignored.txt",
      "nested/inside.ts",
      "node_modules/pkg/index.js",
      ".env",
      ".env.local",
      ".git/HEAD",
      ".git/config",
    ];
    await _runSerially(deniedPaths, async (badPath, index) => {
      const outcome = (await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath(`bad-path-${index}`, badPath),
        harness.ctxHandle.ctx,
      )) as ToolOutcomeRecord | undefined;
      expect(outcome?.block, `Expected path to be blocked: ${badPath}`).toBe(
        true,
      );
      expect(typeof outcome?.reason).toBe("string");
    });

    const badPagingInputs: Array<Record<string, unknown>> = [
      { path: "src/date.ts", offset: 0 },
      { path: "src/date.ts", offset: -1 },
      { path: "src/date.ts", offset: 1.5 },
      { path: "src/date.ts", offset: Number.NaN },
      { path: "src/date.ts", limit: 0 },
      { path: "src/date.ts", limit: -3 },
      { path: "src/date.ts", limit: 2.5 },
      { path: "src/date.ts", limit: Number.POSITIVE_INFINITY },
      { path: "src/date.ts", offset: "1" },
      { path: "src/date.ts", file_path: "src/date.ts" },
    ];
    await _runSerially(badPagingInputs, async (input, index) => {
      const outcome = (await harness.ext.emit(
        "tool_call",
        {
          type: "tool_call",
          toolCallId: `bad-paging-${index}`,
          toolName: "read",
          input,
        },
        harness.ctxHandle.ctx,
      )) as ToolOutcomeRecord | undefined;
      expect(outcome?.block).toBe(true);
    });

    expect(
      await harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("good-read", "src/date.ts"),
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    _expectZeroSideEffectCalls(bundle);
  });

  it("blocks target swaps while awaiting admission and converts admission errors into explicit blocks", async () => {
    const fixture = await _createDateWorkspaceFixture({ git: false });
    await writeFile(
      join(fixture.outsideDir, "secret.txt"),
      "top-secret\n",
      "utf8",
    );
    const targetFile = join(fixture.cwd, "src", "date.ts");
    let swapStage:
      | "none"
      | "symlink-after-enum"
      | "inode-after-pi-read"
      | "throw" = "symlink-after-enum";

    const bundle = await _createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          if (swapStage === "throw") {
            throw new Error("simulated enumeration failure");
          }
          const result = await enumerateDetailed(enumOptions);
          if (swapStage === "symlink-after-enum") {
            await unlink(targetFile);
            await symlink(join(fixture.outsideDir, "secret.txt"), targetFile);
          }
          return result;
        },
        makeWorkspacePathFromInputFn: async (pathOptions) => {
          const result = await makeWorkspacePathFromInput(pathOptions);
          if (swapStage === "inode-after-pi-read") {
            const replacement = join(fixture.cwd, "src", "replacement.tmp");
            await writeFile(replacement, "swapped-inode\n", "utf8");
            await rename(replacement, targetFile);
          }
          return result;
        },
      },
    });
    const { harness } = bundle;
    await _startPromptTurn(harness, 0);

    const symlinkSwapOutcome = (await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("swap-symlink", "src/date.ts"),
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    expect(symlinkSwapOutcome?.block).toBe(true);

    // Restore regular file and test inode swap after pi-read resolution.
    await unlink(targetFile);
    await writeFile(
      targetFile,
      "export function parseDate() { return null; }\n",
      "utf8",
    );
    swapStage = "inode-after-pi-read";
    const inodeSwapOutcome = (await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("swap-inode", "src/date.ts"),
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    expect(inodeSwapOutcome?.block).toBe(true);

    // Unexpected errors must return explicit block, never throw.
    swapStage = "throw";
    const throwOutcome = (await harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("throw-err", "src/date.ts"),
      harness.ctxHandle.ctx,
    )) as ToolOutcomeRecord | undefined;
    expect(throwOutcome?.block).toBe(true);
    expect(typeof throwOutcome?.reason).toBe("string");
    _expectZeroSideEffectCalls(bundle);
  });

  it("rechecks cancellation, deadline, liveness, settling, unready-started runs, and post-wait ctx.cwd drift", async () => {
    const fixture = await _createDateWorkspaceFixture({ git: false });

    // Cancellation during wait.
    const abortController = new AbortController();
    const cancelDeferred = createDeferred<void>();
    const cancelBundle = await _createPlanningHarness({
      fixture,
      signal: abortController.signal,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await cancelDeferred.promise;
          return result;
        },
      },
    });
    await _startPromptTurn(cancelBundle.harness, 0);
    const pendingCancel = cancelBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-cancel", "src/date.ts"),
      cancelBundle.harness.ctxHandle.ctx,
    );
    abortController.abort();
    cancelDeferred.resolve();
    expect(await pendingCancel).toMatchObject({ block: true });

    // Deadline expiry during wait.
    vi.useFakeTimers();
    const deadlineDeferred = createDeferred<void>();
    const deadlineBundle = await _createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await deadlineDeferred.promise;
          return result;
        },
      },
    });
    await _startPromptTurn(deadlineBundle.harness, 0);
    const pendingDeadline = deadlineBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-deadline", "src/date.ts"),
      deadlineBundle.harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    deadlineDeferred.resolve();
    expect(await pendingDeadline).toMatchObject({
      block: true,
      terminate: true,
    });

    // Session failure during wait.
    vi.useRealTimers();
    const livenessDeferred = createDeferred<void>();
    const liveBundle = await _createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await livenessDeferred.promise;
          return result;
        },
      },
    });
    await _startPromptTurn(liveBundle.harness, 0);
    const pendingLive = liveBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-fail", "src/date.ts"),
      liveBundle.harness.ctxHandle.ctx,
    );
    liveBundle.harness.session.fail({
      available: false,
      code: "resident-lost",
      message: "Resident lost mid-admission",
      fix: "Check ollama ps",
    });
    livenessDeferred.resolve();
    expect(await pendingLive).toMatchObject({ block: true });

    // Settling started while read admission is still awaiting enumeration.
    const settlingDeferred = createDeferred<void>();
    const settlingBundle = await _createPlanningHarness({
      fixture,
      planningOverrides: {
        enumerateDetailedFn: async (enumOptions) => {
          const result = await enumerateDetailed(enumOptions);
          await settlingDeferred.promise;
          return result;
        },
      },
    });
    await _startPromptTurn(settlingBundle.harness, 0);
    const pendingWhileSettling = settlingBundle.harness.ext.emit(
      "tool_call",
      makeReadToolCallFromPath("wait-settling", "src/date.ts"),
      settlingBundle.harness.ctxHandle.ctx,
    );
    const settlingPromise = settlingBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      settlingBundle.harness.ctxHandle.ctx,
    );
    settlingDeferred.resolve();
    expect(await pendingWhileSettling).toMatchObject({ block: true });
    await settlingPromise;

    // Unready-started run stays blocked even if session_start activates later.
    const lateReadyBundle = await _createPlanningHarness({
      fixture,
      emitSessionStart: false,
    });
    await _startPromptTurn(lateReadyBundle.harness, 0);
    await lateReadyBundle.harness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      lateReadyBundle.harness.ctxHandle.ctx,
    );
    expect(
      await lateReadyBundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("late-ready-read", "src/date.ts"),
        lateReadyBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });

    // Mutating ctx.cwd during makeWorkspacePathFromInput blocks admission.
    const driftCtxRef: { ctx?: Record<string, unknown> } = {};
    const cwdDriftBundle = await _createPlanningHarness({
      fixture,
      planningOverrides: {
        makeWorkspacePathFromInputFn: async (pathOptions) => {
          const result = await makeWorkspacePathFromInput(pathOptions);
          if (driftCtxRef.ctx !== undefined) {
            driftCtxRef.ctx["cwd"] = fixture.outsideDir;
          }
          return result;
        },
      },
    });
    driftCtxRef.ctx = cwdDriftBundle.harness.ctxHandle.ctx;
    await _startPromptTurn(cwdDriftBundle.harness, 0);
    expect(
      await cwdDriftBundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("post-wait-cwd-drift", "src/date.ts"),
        cwdDriftBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
  });

  it("preserves 60m wall-time, 100-turn, and 20-unchanged-tool-turn budgets including blocked calls and retries while preserving ordinary diagnostics", async () => {
    const fixture = await _createDateWorkspaceFixture({ git: false });

    // 20 unchanged tool turns including blocked write/bash calls and retries.
    const unchangedBundle = await _createPlanningHarness({ fixture });
    await unchangedBundle.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await unchangedBundle.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await _runSerially(
      Array.from({ length: 10 }, (_unused, index) => {
        return index;
      }),
      async (turn) => {
        await emitTurnWithTools({
          ext: unchangedBundle.harness.ext,
          ctx: unchangedBundle.harness.ctxHandle.ctx,
          turnIndex: turn,
          toolCalls: [
            {
              type: "tool_call",
              toolCallId: `blk-${turn}`,
              toolName: "bash",
              input: { command: `echo blocked-${turn}` },
            },
          ],
        });
      },
    );
    await unchangedBundle.harness.ext.emit(
      "agent_end",
      { type: "agent_end", messages: [] },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await unchangedBundle.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    await _runSerially(
      Array.from({ length: MAX_UNCHANGED_TURNS - 10 }, (_unused, offset) => {
        return offset + 10;
      }),
      async (turn) => {
        await emitTurnWithTools({
          ext: unchangedBundle.harness.ext,
          ctx: unchangedBundle.harness.ctxHandle.ctx,
          turnIndex: turn,
          toolCalls: [
            {
              type: "tool_call",
              toolCallId: `w-${turn}`,
              toolName: "write",
              input: { path: `f-${turn}.txt`, content: "no" },
            },
          ],
        });
      },
    );
    expect(unchangedBundle.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await unchangedBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      unchangedBundle.harness.ctxHandle.ctx,
    );
    expect(unchangedBundle.harness.reportError).toHaveBeenCalledTimes(1);
    expect(
      unchangedBundle.harness.reportError.mock.calls[0]?.[0].message,
    ).toContain("unchanged tool-turn budget exhausted");
    expect(_getPlanStatuses(unchangedBundle.harness)).toHaveLength(1);

    // 100-turn limit stops before request 101.
    const turnsBundle = await _createPlanningHarness({ fixture });
    await turnsBundle.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      turnsBundle.harness.ctxHandle.ctx,
    );
    await _runSerially(
      Array.from({ length: MAX_RUN_TURNS }, (_unused, index) => {
        return index;
      }),
      async (turn) => {
        await emitTurnWithTools({
          ext: turnsBundle.harness.ext,
          ctx: turnsBundle.harness.ctxHandle.ctx,
          turnIndex: turn,
          toolResultCount: 0,
        });
      },
    );
    await turnsBundle.harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: MAX_RUN_TURNS, timestamp: 0 },
      turnsBundle.harness.ctxHandle.ctx,
    );
    await turnsBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      turnsBundle.harness.ctxHandle.ctx,
    );
    expect(turnsBundle.harness.reportError).toHaveBeenCalledTimes(1);
    expect(
      turnsBundle.harness.reportError.mock.calls[0]?.[0].message,
    ).toContain("turn budget exhausted");
    expect(_getPlanStatuses(turnsBundle.harness)).toHaveLength(1);

    // 60m wall-time limit.
    vi.useFakeTimers();
    const wallBundle = await _createPlanningHarness({ fixture });
    await wallBundle.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      wallBundle.harness.ctxHandle.ctx,
    );
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    await wallBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      wallBundle.harness.ctxHandle.ctx,
    );
    expect(wallBundle.harness.reportError).toHaveBeenCalledTimes(1);
    expect(wallBundle.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
    expect(_getPlanStatuses(wallBundle.harness)).toHaveLength(1);
  });

  it("refuses clean settlement on non-stop outcomes, dangling turn_start, delayed abort, queue, failure, replacement, or missing readiness", async () => {
    const fixture = await _createDateWorkspaceFixture({ git: false });

    // Non-"stop" assistant outcomes and dangling turn_start must not settle.
    const stopBundle = await _createPlanningHarness({ fixture });
    const rejectedStopReasons = [
      "toolUse",
      "length",
      "error",
      "aborted",
    ] as const;
    await _runSerially(rejectedStopReasons, async (stopReason) => {
      await _startPromptTurn(stopBundle.harness, 0);
      await _emitAssistantTurnEnd({
        harness: stopBundle.harness,
        turnIndex: 0,
        stopReason,
      });
      await stopBundle.harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: false },
        stopBundle.harness.ctxHandle.ctx,
      );
    });
    // Dangling turn_start after a prior turn_end with stopReason "stop".
    await _startPromptTurn(stopBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: stopBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await stopBundle.harness.ext.emit(
      "turn_start",
      { type: "turn_start", turnIndex: 1, timestamp: 0 },
      stopBundle.harness.ctxHandle.ctx,
    );
    await stopBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      stopBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(stopBundle.harness)).toHaveLength(1);

    // Delayed abort observed during settlement drain.
    let triggerObservedAbort: (() => void) | undefined;
    let pauseSettlementCwd = false;
    const settleWaitDeferred = createDeferred<string>();
    const delayedBundle = await _createPlanningHarness({
      fixture,
      bindOverrides: {
        observeSessionAbort: (entry) => {
          triggerObservedAbort = entry.onAbort;
          return () => {};
        },
        resolveRealCwdFn: async (cwd) => {
          if (pauseSettlementCwd) {
            return settleWaitDeferred.promise;
          }
          return realpath(cwd);
        },
      },
    });
    expect(_getPlanStatuses(delayedBundle.harness)).toHaveLength(1);
    await _startPromptTurn(delayedBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: delayedBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    pauseSettlementCwd = true;
    const settlingPromise = delayedBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      delayedBundle.harness.ctxHandle.ctx,
    );
    triggerObservedAbort?.();
    settleWaitDeferred.resolve(fixture.cwd);
    await settlingPromise;
    expect(_getPlanStatuses(delayedBundle.harness)).toHaveLength(1);

    // Replacement during settlement suppresses old prompt; next gets ordinal 2.
    let pauseReplaceCwd = false;
    const replaceDeferred = createDeferred<string>();
    const replaceBundle = await _createPlanningHarness({
      fixture,
      bindOverrides: {
        resolveRealCwdFn: async (cwd) => {
          if (pauseReplaceCwd) {
            pauseReplaceCwd = false;
            return replaceDeferred.promise;
          }
          return realpath(cwd);
        },
      },
    });
    await _startPromptTurn(replaceBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: replaceBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    pauseReplaceCwd = true;
    const firstSettle = replaceBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      replaceBundle.harness.ctxHandle.ctx,
    );
    await _startPromptTurn(replaceBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: replaceBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    replaceDeferred.resolve(fixture.cwd);
    await firstSettle;
    expect(_getPlanStatuses(replaceBundle.harness)).toHaveLength(1);
    await replaceBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      replaceBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(replaceBundle.harness)).toEqual([
      expect.objectContaining({ phase: "ready", promptOrdinal: 0 }),
      expect.objectContaining({ phase: "settled", promptOrdinal: 2 }),
    ]);

    // Prior clean settlement never authenticates later failed/queued prompts.
    const queueBundle = await _createPlanningHarness({ fixture });
    await _startPromptTurn(queueBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(queueBundle.harness)).toEqual([
      expect.objectContaining({ phase: "ready", promptOrdinal: 0 }),
      expect.objectContaining({ phase: "settled", promptOrdinal: 1 }),
    ]);

    await _startPromptTurn(queueBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    queueBundle.harness.ctxHandle.setPendingMessages(true);
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(queueBundle.harness)).toHaveLength(2);

    queueBundle.harness.ctxHandle.setPendingMessages(false);
    await _startPromptTurn(queueBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: undefined },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(queueBundle.harness)).toHaveLength(2);

    // M3 failure during prompt prevents clean settlement.
    await _startPromptTurn(queueBundle.harness, 0);
    await _emitAssistantTurnEnd({
      harness: queueBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    queueBundle.harness.session.fail({
      available: false,
      code: "input-unverified",
      message: "Unverified input",
      fix: "Retry",
    });
    await queueBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      queueBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(queueBundle.harness)).toHaveLength(2);

    // Direct user_bash is refused and latches planning failure.
    const bashBundle = await _createPlanningHarness({ fixture });
    expect(
      await bashBundle.harness.ext.emit(
        "user_bash",
        {
          type: "user_bash",
          command: "echo hi",
          excludeFromContext: false,
          cwd: fixture.cwd,
        },
        bashBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({
      result: { cancelled: true, exitCode: 1 },
    });
    expect(bashBundle.harness.session.getFailure()).toBeDefined();

    // Missing readiness blocks input/reads and emits no planning status.
    const unreadyBundle = await _createPlanningHarness({
      fixture,
      emitSessionStart: false,
    });
    expect(_getPlanStatuses(unreadyBundle.harness)).toHaveLength(0);
    expect(
      await unreadyBundle.harness.ext.emit(
        "input",
        { type: "input", text: "goal", source: "rpc" },
        unreadyBundle.harness.ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
    await _startPromptTurn(unreadyBundle.harness, 0);
    expect(
      await unreadyBundle.harness.ext.emit(
        "tool_call",
        makeReadToolCallFromPath("unready-read", "src/date.ts"),
        unreadyBundle.harness.ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
    await _emitAssistantTurnEnd({
      harness: unreadyBundle.harness,
      turnIndex: 0,
      stopReason: "stop",
    });
    await unreadyBundle.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      unreadyBundle.harness.ctxHandle.ctx,
    );
    expect(_getPlanStatuses(unreadyBundle.harness)).toHaveLength(0);

    // Missing M3 readiness during session_start -> no ready status.
    const coldM3Bundle = await _createPlanningHarness({
      fixture,
      startSession: false,
    });
    expect(_getPlanStatuses(coldM3Bundle.harness)).toHaveLength(0);

    // Status codec rejects relative cwd paths.
    expect(
      parsePlanningStatusText(
        JSON.stringify({
          version: 1,
          phase: "ready",
          runId: _RUN_ID,
          correlation: _CORRELATION,
          cwd: "relative/path",
          promptOrdinal: 0,
        }),
      ),
    ).toBeUndefined();
  });

  it("rejects binding planning mode together with readChecks", async () => {
    const { session } = await createReadyGuardSession();
    suite.trackSession(session);
    const ext = createGuardTestExtension();
    expect(() => {
      bindGuards({
        pi: ext.pi,
        session,
        readChecks: async () => {
          return {
            selection: { kind: "omitted" },
            launchCwd: "/tmp",
          };
        },
        planning: {
          runId: _RUN_ID,
          correlation: _CORRELATION,
        },
      });
    }).toThrow(/planning|readChecks|check/i);
  });
});
