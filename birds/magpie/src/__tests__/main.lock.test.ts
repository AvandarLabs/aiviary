import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import readDirRedirect from "../../vendor/read-dir-redirect.ts";
import { MAGPIE_MODEL } from "../model/MagpieModelHelpers/MagpieModelHelpers.ts";
import {
  MAGPIE_PLAN_RPC_FLAG,
  MAGPIE_PLAN_STATUS_KEY,
  buildPlanningChildArgvSuffix,
  buildPlanningRpcFlagValue,
  parsePlanningStatusText,
} from "../planning/readPolicy.ts";
import {
  createObservedShowPayload,
  createObservedTagsPayload,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../runtime/__tests__/observations.ts";
import { MAGPIE_RUNTIME_OWNER_SYMBOL } from "../runtime/bindSession/bindSession.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../runtime/session/buildStatus.ts";

type LockSwitchFixture = {
  sessionDir: string;
  targetCwd: string;
  packageDir: string;
  configDir: string;
  foreignSession: string;
  collidingSession: string;
};

function _createPrescribedModel(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    provider: MAGPIE_MODEL.provider,
    id: MAGPIE_MODEL.id,
    api: MAGPIE_MODEL.api,
    baseUrl: MAGPIE_MODEL.baseUrl,
    contextWindow: MAGPIE_MODEL.contextWindow,
    maxTokens: MAGPIE_MODEL.maxTokens,
    input: [MAGPIE_MODEL.input],
    compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
    ...overrides,
  };
}

type MockHandler = (event: unknown, ctx: unknown) => unknown;

async function _dispatchMockEvent(options: {
  event: string;
  registered: readonly MockHandler[];
  payload: unknown;
  ctx: unknown;
}): Promise<unknown> {
  let lastResult: unknown;
  for (const currentHandler of options.registered) {
    const outcome = await currentHandler(options.payload, options.ctx);
    if (outcome === undefined) {
      continue;
    }
    lastResult = outcome;
    if (
      options.event === "tool_call" &&
      typeof outcome === "object" &&
      outcome !== null &&
      "block" in outcome &&
      outcome.block === true
    ) {
      return outcome;
    }
  }
  return lastResult;
}

function _createMockEventRegistry(): {
  handlers: Map<string, MockHandler>;
  getHandlerCount: (event: string) => number;
  on: (event: string, handler: MockHandler) => () => void;
} {
  const handlerLists = new Map<string, MockHandler[]>();
  const handlers = new Map<string, MockHandler>();
  const syncEvent = (event: string): void => {
    const list = handlerLists.get(event) ?? [];
    if (list.length === 0) {
      handlers.delete(event);
      return;
    }
    handlers.set(event, (payload, ctx) => {
      return _dispatchMockEvent({
        event,
        registered: list.slice(),
        payload,
        ctx,
      });
    });
  };
  const on = (event: string, handler: MockHandler): (() => void) => {
    const list = handlerLists.get(event) ?? [];
    list.push(handler);
    handlerLists.set(event, list);
    syncEvent(event);
    return () => {
      const current = handlerLists.get(event);
      const index = current?.indexOf(handler) ?? -1;
      if (current !== undefined && index !== -1) {
        current.splice(index, 1);
        syncEvent(event);
      }
    };
  };
  const getHandlerCount = (event: string): number => {
    return handlerLists.get(event)?.length ?? 0;
  };
  return { handlers, getHandlerCount, on };
}

function _createMockPi(setModel: (model: unknown) => Promise<boolean>): {
  pi: ExtensionAPI;
  handlers: Map<string, MockHandler>;
} {
  const { handlers, on } = _createMockEventRegistry();
  // Third-party ExtensionAPI has dozens of methods unused by these hooks.
  const pi = {
    on,
    setModel,
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => {
      return undefined;
    }),
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

function _resetGlobalOwner(): void {
  Reflect.deleteProperty(globalThis, MAGPIE_RUNTIME_OWNER_SYMBOL);
}

function _seedLockSwitchFiles(directory: string): LockSwitchFixture {
  const sessionDir = join(directory, "sessions");
  const foreignDir = join(directory, "foreign");
  const targetCwd = join(directory, "target-cwd");
  const packageDir = join(directory, "package");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(foreignDir, { recursive: true });
  mkdirSync(targetCwd, { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  const configDir = ".pi-isolated-0123456789abcdef0123456789abcdef";
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "1.8.0",
      bin: { pi: "dist/bundle/cli.js" },
      piConfig: { configDir },
    }),
  );
  const foreignSession = join(foreignDir, "other.jsonl");
  writeFileSync(
    foreignSession,
    `${JSON.stringify({ type: "session", id: "other", cwd: targetCwd })}\n`,
  );
  const collidingSession = join(sessionDir, "collide.jsonl");
  writeFileSync(
    collidingSession,
    `${JSON.stringify({ type: "session", id: "collide", cwd: targetCwd })}\n`,
  );
  return {
    sessionDir,
    targetCwd,
    packageDir,
    configDir,
    foreignSession,
    collidingSession,
  };
}

async function _assertSwitchConfinement(
  options: Readonly<{
    beforeSwitch: ((event: unknown, ctx: unknown) => unknown) | undefined;
    ctx: Record<string, unknown>;
    fixture: Readonly<LockSwitchFixture>;
  }>,
): Promise<void> {
  const { beforeSwitch, ctx, fixture } = options;
  const resumeEvent = (targetSessionFile: string) => {
    return {
      type: "session_before_switch",
      reason: "resume",
      targetSessionFile,
    };
  };
  expect(beforeSwitch).toBeDefined();
  expect(
    await beforeSwitch?.(resumeEvent(fixture.foreignSession), ctx),
  ).toEqual({ cancel: true });
  expect(
    await beforeSwitch?.(resumeEvent(fixture.collidingSession), ctx),
  ).toBeUndefined();
  mkdirSync(join(fixture.targetCwd, fixture.configDir));
  expect(
    await beforeSwitch?.(resumeEvent(fixture.collidingSession), ctx),
  ).toEqual({ cancel: true });
  expect(
    await beforeSwitch?.({ type: "session_before_switch", reason: "new" }, ctx),
  ).toBeUndefined();
}

async function _assertFirstInstanceLatch(
  options: Readonly<{
    first: ReturnType<typeof _createMockPi>;
    ctx: Record<string, unknown>;
    setModel: ReturnType<typeof vi.fn>;
    notify: ReturnType<typeof vi.fn>;
    setStatus: ReturnType<typeof vi.fn>;
    abort: ReturnType<typeof vi.fn>;
  }>,
): Promise<void> {
  const { first, ctx } = options;
  await first.handlers.get("session_start")?.(
    { type: "session_start", reason: "resume" },
    ctx,
  );
  expect(options.notify).toHaveBeenCalled();
  expect(options.setModel).not.toHaveBeenCalled();
  expect(options.setStatus).toHaveBeenCalledWith(
    MAGPIE_RUNTIME_STATUS_KEY,
    expect.stringContaining("blocked"),
  );
  const input = await first.handlers.get("input")?.(
    { type: "input", text: "hello", source: "interactive" },
    ctx,
  );
  expect(input).toEqual({ action: "handled" });
  const tool = await first.handlers.get("tool_call")?.(
    { type: "tool_call", toolCallId: "t1", toolName: "read", input: {} },
    ctx,
  );
  expect(tool).toMatchObject({ block: true });
  await first.handlers.get("before_agent_start")?.(
    { type: "before_agent_start" },
    ctx,
  );
  expect(options.abort).toHaveBeenCalled();
  await first.handlers.get("session_shutdown")?.(
    { type: "session_shutdown", reason: "reload" },
    ctx,
  );
  expect(options.setStatus).toHaveBeenLastCalledWith(
    MAGPIE_RUNTIME_STATUS_KEY,
    undefined,
  );
}

function _createReplacementLockContext(sessionDir: string) {
  const activeModel = _createPrescribedModel();
  const setStatus = vi.fn();
  return {
    setStatus,
    ctx: {
      mode: "rpc" as const,
      model: activeModel,
      scopedModels: [{ model: activeModel }],
      sessionManager: {
        getSessionDir: () => {
          return sessionDir;
        },
      },
      ui: { notify: vi.fn(), setStatus },
      abort: vi.fn(),
    },
  };
}

function _installWireRequestRecorder(): Array<{ url: string }> {
  const wireRequests: Array<{ url: string }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    wireRequests.push({ url: new URL(String(input)).pathname });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return wireRequests;
}

async function _assertLatchedChatBlocked(
  wireRequests: ReadonlyArray<Readonly<{ url: string }>>,
): Promise<void> {
  const blocked = await globalThis.fetch(
    "http://127.0.0.1:11434/v1/chat/completions",
    {
      method: "POST",
      body: JSON.stringify({
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "hi" }],
      }),
    },
  );
  expect(blocked.status).toBe(403);
  expect(blocked.headers.get("x-should-retry")).toBe("false");
  expect(
    wireRequests.filter(({ url }) => {
      return url === "/v1/chat/completions";
    }),
  ).toHaveLength(0);
}

async function _assertReplacementRemainsLatched(
  sessionDir: string,
): Promise<void> {
  const second = _createMockPi(
    vi.fn(async () => {
      return true;
    }),
  );
  const wireRequests = _installWireRequestRecorder();
  magpieModelLock(second.pi);
  const replacement = _createReplacementLockContext(sessionDir);
  await second.handlers.get("session_start")?.(
    { type: "session_start", reason: "reload" },
    replacement.ctx,
  );
  expect(replacement.setStatus).toHaveBeenCalledWith(
    MAGPIE_RUNTIME_STATUS_KEY,
    expect.stringContaining("blocked"),
  );
  expect(
    await second.handlers.get("input")?.(
      { type: "input", text: "after reload", source: "rpc" },
      replacement.ctx,
    ),
  ).toEqual({ action: "handled" });
  await _assertLatchedChatBlocked(wireRequests);
  await second.handlers.get("session_shutdown")?.(
    { type: "session_shutdown", reason: "quit" },
    replacement.ctx,
  );
}

async function _runLockSwitchAndLatchFlow(directory: string): Promise<void> {
  const fixture = _seedLockSwitchFiles(directory);
  process.env["PI_PACKAGE_DIR"] = fixture.packageDir;
  const setModel = vi.fn(async () => {
    return false;
  });
  const first = _createMockPi(setModel);
  magpieModelLock(first.pi);
  const activeModel = _createPrescribedModel({
    baseUrl: "http://127.0.0.1:9999/v1",
  });
  const abort = vi.fn();
  const notify = vi.fn();
  const setStatus = vi.fn();
  const ctx = {
    mode: "rpc" as const,
    model: activeModel,
    scopedModels: [{ model: activeModel }],
    sessionManager: {
      getSessionDir: () => {
        return fixture.sessionDir;
      },
    },
    ui: { notify, setStatus },
    abort,
  };
  await _assertSwitchConfinement({
    beforeSwitch: first.handlers.get("session_before_switch"),
    ctx,
    fixture,
  });
  await _assertFirstInstanceLatch({
    first,
    ctx,
    setModel,
    notify,
    setStatus,
    abort,
  });
  await _assertReplacementRemainsLatched(fixture.sessionDir);
}

describe("magpieModelLock", () => {
  it("cancels foreign or colliding-configDir switches, publishes status, and latches failure across replacement", async () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-lock-"));
    const prevPackageDir = process.env["PI_PACKAGE_DIR"];
    const prevExitCode = process.exitCode;
    const prevFetch = globalThis.fetch;
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => {
        return true;
      });
    _resetGlobalOwner();
    try {
      await _runLockSwitchAndLatchFlow(directory);
    } finally {
      globalThis.fetch = prevFetch;
      stderrSpy.mockRestore();
      process.exitCode = prevExitCode;
      _resetGlobalOwner();
      if (prevPackageDir === undefined) {
        delete process.env["PI_PACKAGE_DIR"];
      } else {
        process.env["PI_PACKAGE_DIR"] = prevPackageDir;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const _PLAN_RUN_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const _PLAN_NONCE = "fedcba9876543210fedcba9876543210";
const _PLAN_TOKEN = buildPlanningRpcFlagValue({
  runId: _PLAN_RUN_ID,
  correlation: _PLAN_NONCE,
});
const _PLAN_SUFFIX = buildPlanningChildArgvSuffix({
  runId: _PLAN_RUN_ID,
  correlation: _PLAN_NONCE,
});

type PlanningLockFixture = {
  root: string;
  cwd: string;
  otherCwd: string;
  packageDir: string;
  sessionDir: string;
  cleanup: () => void;
};

function _seedPlanningLockFixture(): PlanningLockFixture {
  const rawRoot = mkdtempSync(join(tmpdir(), "magpie-plan-lock-"));
  const root = realpathSync(rawRoot);
  const cwd = join(root, "workspace");
  const otherCwd = join(root, "other-workspace");
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, "launch");
  const packageDir = join(launchRoot, "package");
  const sessionDir = join(birdHome, "sessions");
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(otherCwd, { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(join(launchRoot, "home"), { recursive: true });
  mkdirSync(join(launchRoot, "tmp"), { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(cwd, "src", "date.ts"),
    "export function parseDate() { return null; }\n",
  );
  return {
    root,
    cwd,
    otherCwd,
    packageDir,
    sessionDir,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function _installHealthyOllamaFetch(): Array<{ url: string }> {
  const wireRequests: Array<{ url: string }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const pathname = new URL(String(input)).pathname;
    wireRequests.push({ url: pathname });
    if (pathname === "/api/tags") {
      return new Response(JSON.stringify(createObservedTagsPayload()), {
        status: 200,
      });
    }
    if (pathname === "/api/show") {
      return new Response(JSON.stringify(createObservedShowPayload()), {
        status: 200,
      });
    }
    if (pathname === "/api/ps") {
      return new Response(
        JSON.stringify(
          createSyntheticPsPayload([
            createSyntheticResidentRow({
              expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
            }),
          ]),
        ),
        {
          status: 200,
        },
      );
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return wireRequests;
}

function _createPlanningLockMockPi(
  flags: Readonly<Record<string, unknown>> = {},
): {
  pi: ExtensionAPI;
  handlers: Map<string, MockHandler>;
  getHandlerCount: (event: string) => number;
  registeredTools: Map<string, ToolDefinition>;
  registerFlag: ReturnType<typeof vi.fn>;
  registerTool: ReturnType<typeof vi.fn>;
  getFlag: ReturnType<typeof vi.fn>;
} {
  const { handlers, getHandlerCount, on } = _createMockEventRegistry();
  const registerFlag = vi.fn();
  const registeredTools = new Map<string, ToolDefinition>();
  const registerTool = vi.fn((tool: ToolDefinition) => {
    registeredTools.set(tool.name, tool);
  });
  const getFlag = vi.fn((name: string) => {
    return flags[name];
  });
  const setModel = vi.fn(async () => {
    return true;
  });
  // Third-party ExtensionAPI has dozens of methods unused by these hooks.
  const pi = {
    on,
    setModel,
    registerFlag,
    registerTool,
    getFlag,
  } as unknown as ExtensionAPI;
  return {
    pi,
    handlers,
    getHandlerCount,
    registeredTools,
    registerFlag,
    registerTool,
    getFlag,
  };
}

function _createPlanningLockContext(
  options: Readonly<{
    cwd: string;
    sessionDir: string;
    mode?: "rpc" | "tui" | "print" | "json";
  }>,
) {
  const activeModel = _createPrescribedModel();
  const setStatus = vi.fn();
  const notify = vi.fn();
  const abort = vi.fn();
  return {
    setStatus,
    notify,
    abort,
    ctx: {
      mode: options.mode ?? "rpc",
      cwd: options.cwd,
      hasUI: true,
      model: activeModel,
      scopedModels: [{ model: activeModel }],
      sessionManager: {
        getSessionDir: () => {
          return options.sessionDir;
        },
      },
      ui: {
        notify,
        setStatus,
        confirm: vi.fn(async () => {
          return false;
        }),
      },
      abort,
      hasPendingMessages: () => {
        return false;
      },
    },
  };
}

function _extractPlanStatusPayloads(
  setStatus: ReturnType<typeof vi.fn>,
): Array<Record<string, unknown>> {
  return setStatus.mock.calls
    .filter((call) => {
      return call[0] === MAGPIE_PLAN_STATUS_KEY && typeof call[1] === "string";
    })
    .map((call) => {
      const parsed = parsePlanningStatusText(call[1]);
      expect(parsed).toBeDefined();
      return parsed as Record<string, unknown>;
    });
}

async function _withLockEnvironment(
  options: Readonly<{
    argv: readonly string[];
    cwd: string;
    packageDir: string;
    healthyOllama?: boolean;
  }>,
  fn: (wireRequests: Array<{ url: string }>) => Promise<void>,
): Promise<void> {
  const prevArgv = process.argv;
  const prevPackageDir = process.env["PI_PACKAGE_DIR"];
  const prevExitCode = process.exitCode;
  const prevFetch = globalThis.fetch;
  const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(options.cwd);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => {
    return true;
  });
  process.argv = [...options.argv];
  process.env["PI_PACKAGE_DIR"] = options.packageDir;
  _resetGlobalOwner();
  const wireRequests =
    options.healthyOllama === false
      ? _installWireRequestRecorder()
      : _installHealthyOllamaFetch();
  try {
    await fn(wireRequests);
  } finally {
    process.argv = prevArgv;
    globalThis.fetch = prevFetch;
    cwdSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = prevExitCode;
    _resetGlobalOwner();
    if (prevPackageDir === undefined) {
      delete process.env["PI_PACKAGE_DIR"];
    } else {
      process.env["PI_PACKAGE_DIR"] = prevPackageDir;
    }
  }
}

describe("magpieModelLock planning RPC pinning", () => {
  it("pins fixed child argv suffix, confirms getFlag at session_start, emits ready/settled status, enforces read-only, and refuses replacement", async () => {
    const fixture = _seedPlanningLockFixture();
    try {
      await _withLockEnvironment(
        {
          argv: [
            "node",
            "pi",
            "--extension",
            "/tmp/ext.ts",
            "--append-system-prompt",
            "/tmp/SYSTEM.md",
            "--theme",
            "/tmp/magpie.json",
            "--use-theme",
            "magpie",
            "--offline",
            "--no-approve",
            "--no-skills",
            "--no-extensions",
            "--no-mcp",
            "--no-prompt-templates",
            "--no-themes",
            "--no-context-files",
            "--model",
            `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
            "--models",
            `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
            ..._PLAN_SUFFIX,
          ],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async (wireRequests) => {
          const first = _createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN,
          });
          magpieModelLock(first.pi);
          expect(first.registerFlag).toHaveBeenCalledWith(
            MAGPIE_PLAN_RPC_FLAG,
            expect.objectContaining({ type: "string" }),
          );
          expect(first.registerTool).toHaveBeenCalledWith(
            expect.objectContaining({ name: "read" }),
          );

          const ctxHandle = _createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await first.handlers.get("session_start")?.(
            { type: "session_start", reason: "startup" },
            ctxHandle.ctx,
          );
          expect(_extractPlanStatusPayloads(ctxHandle.setStatus)).toEqual([
            {
              version: 1,
              phase: "ready",
              runId: _PLAN_RUN_ID,
              correlation: _PLAN_NONCE,
              cwd: fixture.cwd,
              promptOrdinal: 0,
            },
          ]);

          await first.handlers.get("before_agent_start")?.(
            { type: "before_agent_start" },
            ctxHandle.ctx,
          );
          await first.handlers.get("turn_start")?.(
            { type: "turn_start", turnIndex: 0, timestamp: 0 },
            ctxHandle.ctx,
          );
          expect(
            await first.handlers.get("tool_call")?.(
              {
                type: "tool_call",
                toolCallId: "read-1",
                toolName: "read",
                input: { path: "src/date.ts" },
              },
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          expect(
            await first.handlers.get("tool_call")?.(
              {
                type: "tool_call",
                toolCallId: "write-1",
                toolName: "write",
                input: { path: "src/date.ts", content: "x" },
              },
              ctxHandle.ctx,
            ),
          ).toMatchObject({ block: true });
          await first.handlers.get("turn_end")?.(
            {
              type: "turn_end",
              turnIndex: 0,
              message: { role: "assistant", content: [], stopReason: "stop" },
              toolResults: [],
              messageEntryId: "m-0",
              toolResultEntryIds: [],
              entries: [],
              continue: false,
              outcome: "completed",
            },
            ctxHandle.ctx,
          );
          await first.handlers.get("agent_settled")?.(
            { type: "agent_settled", aborted: false },
            ctxHandle.ctx,
          );
          expect(_extractPlanStatusPayloads(ctxHandle.setStatus)).toEqual([
            {
              version: 1,
              phase: "ready",
              runId: _PLAN_RUN_ID,
              correlation: _PLAN_NONCE,
              cwd: fixture.cwd,
              promptOrdinal: 0,
            },
            {
              version: 1,
              phase: "settled",
              runId: _PLAN_RUN_ID,
              correlation: _PLAN_NONCE,
              cwd: fixture.cwd,
              promptOrdinal: 1,
            },
          ]);

          await first.handlers.get("session_before_switch")?.(
            { type: "session_before_switch", reason: "new" },
            ctxHandle.ctx,
          );
          expect(
            await first.handlers.get("input")?.(
              { type: "input", text: "after switch", source: "rpc" },
              ctxHandle.ctx,
            ),
          ).toEqual({ action: "handled" });

          // Second magpieModelLock on same owner refuses replacement cleanly.
          const second = _createPlanningLockMockPi({
            "magpie-plan-rpc": _PLAN_TOKEN,
          });
          magpieModelLock(second.pi);
          const secondCtx = _createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await second.handlers.get("session_start")?.(
            { type: "session_start", reason: "reload" },
            secondCtx.ctx,
          );
          expect(_extractPlanStatusPayloads(secondCtx.setStatus)).toHaveLength(
            0,
          );
          expect(
            await second.handlers.get("input")?.(
              { type: "input", text: "after reload", source: "rpc" },
              secondCtx.ctx,
            ),
          ).toEqual({ action: "handled" });
          await _assertLatchedChatBlocked(wireRequests);
          await second.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            secondCtx.ctx,
          );
        },
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("ignores lookalike planning tokens after a real -- delimiter and keeps ordinary binding unchanged", async () => {
    const fixture = _seedPlanningLockFixture();
    try {
      await _withLockEnvironment(
        {
          argv: [
            "node",
            "pi",
            "--mode",
            "rpc",
            "--no-session",
            "--",
            "--mode",
            "rpc",
            "--no-session",
            "--magpie-plan-rpc",
            _PLAN_TOKEN,
          ],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const mock = _createPlanningLockMockPi({});
          magpieModelLock(mock.pi);
          const ctxHandle = _createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await mock.handlers.get("session_start")?.(
            { type: "session_start", reason: "startup" },
            ctxHandle.ctx,
          );
          expect(_extractPlanStatusPayloads(ctxHandle.setStatus)).toHaveLength(
            0,
          );
          expect(
            await mock.handlers.get("input")?.(
              { type: "input", text: "ordinary prompt", source: "rpc" },
              ctxHandle.ctx,
            ),
          ).toEqual({ action: "continue" });
          await mock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            ctxHandle.ctx,
          );
        },
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses missing/malformed planning values, mixed check mode, and wrong cwd or mode without ready signal or coding fallback", async () => {
    const fixture = _seedPlanningLockFixture();
    const cases: Array<{
      label: string;
      argv: string[];
      flags: Record<string, unknown>;
      cwd: string;
      mode: "rpc" | "tui" | "print" | "json";
    }> = [
      {
        label: "missing value",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
        ],
        flags: {},
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "malformed value",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          "not-valid",
        ],
        flags: { "magpie-plan-rpc": "not-valid" },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "equals syntax instead of fixed suffix",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          `--magpie-plan-rpc=${_PLAN_TOKEN}`,
        ],
        flags: { "magpie-plan-rpc": _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "missing --no-session in suffix",
        argv: ["node", "pi", "--mode", "rpc", "--magpie-plan-rpc", _PLAN_TOKEN],
        flags: { "magpie-plan-rpc": _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "extra trailing argument after fixed suffix",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          _PLAN_TOKEN,
          "extra",
        ],
        flags: { "magpie-plan-rpc": _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "mixed check mode in argv",
        argv: [
          "node",
          "pi",
          "--magpie-checks",
          '[{"id":"dates","command":"true"}]',
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          _PLAN_TOKEN,
        ],
        flags: {
          "magpie-checks": '[{"id":"dates","command":"true"}]',
          "magpie-plan-rpc": _PLAN_TOKEN,
        },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "mixed check mode via getFlag",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          _PLAN_TOKEN,
        ],
        flags: {
          "magpie-checks": '[{"id":"dates","command":"true"}]',
          "magpie-plan-rpc": _PLAN_TOKEN,
        },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "missing getFlag confirmation at session_start",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          _PLAN_TOKEN,
        ],
        flags: {},
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "wrong cwd",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          _PLAN_TOKEN,
        ],
        flags: { "magpie-plan-rpc": _PLAN_TOKEN },
        cwd: fixture.otherCwd,
        mode: "rpc",
      },
      {
        label: "wrong mode",
        argv: ["node", "pi", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "print",
      },
      {
        label: "forbidden --skill prefix flag",
        argv: ["node", "pi", "--skill", "./evil/SKILL.md", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --system-prompt prefix flag",
        argv: ["node", "pi", "--system-prompt", "override", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --session-dir prefix flag",
        argv: ["node", "pi", "--session-dir", "/tmp/s", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --agent-dir prefix flag",
        argv: ["node", "pi", "--agent-dir", "/tmp/a", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --api-key prefix flag",
        argv: ["node", "pi", "--api-key", "secret", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --tools prefix flag",
        argv: ["node", "pi", "--tools", "bash,write", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --export prefix flag",
        argv: ["node", "pi", "--export", "out.html", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --approve prefix flag",
        argv: ["node", "pi", "--approve", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "equals-syntax prefix flag",
        argv: ["node", "pi", "--extension=foo.ts", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --help prefix flag",
        argv: ["node", "pi", "--help", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --list-models prefix flag",
        argv: ["node", "pi", "--list-models", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "unknown short prefix flag",
        argv: ["node", "pi", "-x", ..._PLAN_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
    ];
    try {
      await cases.reduce<Promise<void>>(async (previous, testCase) => {
        await previous;
        await _withLockEnvironment(
          {
            argv: testCase.argv,
            cwd: fixture.cwd,
            packageDir: fixture.packageDir,
          },
          async (wireRequests) => {
            const mock = _createPlanningLockMockPi(testCase.flags);
            magpieModelLock(mock.pi);
            const ctxHandle = _createPlanningLockContext({
              cwd: testCase.cwd,
              sessionDir: fixture.sessionDir,
              mode: testCase.mode,
            });
            await mock.handlers.get("session_start")?.(
              { type: "session_start", reason: "startup" },
              ctxHandle.ctx,
            );
            expect(
              _extractPlanStatusPayloads(ctxHandle.setStatus),
              testCase.label,
            ).toHaveLength(0);
            expect(
              await mock.handlers.get("input")?.(
                { type: "input", text: "goal", source: "rpc" },
                ctxHandle.ctx,
              ),
              testCase.label,
            ).toEqual({ action: "handled" });
            await _assertLatchedChatBlocked(wireRequests);
            await mock.handlers.get("session_shutdown")?.(
              { type: "session_shutdown", reason: "quit" },
              ctxHandle.ctx,
            );
          },
        );
      }, Promise.resolve());
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps read-dir-redirect inert at the planning result-hook boundary before filesystem lookups while preserving ordinary redirects", async () => {
    const fixture = _seedPlanningLockFixture();
    const swapTarget = join(fixture.cwd, "src", "swap-target.ts");
    const outsideDir = join(fixture.root, "outside-secret-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "outside-secret-entry.txt"), "secret\n");
    writeFileSync(swapTarget, "export const original = 1;\n");

    try {
      // 1. Standard load order (magpieModelLock then readDirRedirect):
      //    readDirRedirect gets its own extension-scoped pi whose getFlag
      //    always returns undefined for magpie-plan-rpc; the real runtime
      //    owner pin alone must suppress tool_result registration.
      await _withLockEnvironment(
        {
          argv: ["node", "pi", ..._PLAN_SUFFIX],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const lockMock = _createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN,
          });
          const redirectMock = _createPlanningLockMockPi({});
          magpieModelLock(lockMock.pi);
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(0);
          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            _createPlanningLockContext({
              cwd: fixture.cwd,
              sessionDir: fixture.sessionDir,
            }).ctx,
          );
        },
      );

      // 2. Reverse load order (readDirRedirect loaded before magpieModelLock):
      //    readDirRedirect's extension-scoped getFlag ALWAYS returns undefined
      //    for magpie-plan-rpc. Swapping an admitted file to a directory
      //    causes pinnedReadTool to throw, and the real runtime owner pin
      //    alone makes readDirRedirect return undefined BEFORE reading
      //    event.input or touching the filesystem.
      await _withLockEnvironment(
        {
          argv: ["node", "pi", ..._PLAN_SUFFIX],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const redirectMock = _createPlanningLockMockPi({});
          const lockMock = _createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: _PLAN_TOKEN,
          });
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(1);
          magpieModelLock(lockMock.pi);
          expect(redirectMock.pi.getFlag(MAGPIE_PLAN_RPC_FLAG)).toBeUndefined();
          const ctxHandle = _createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
          });
          await lockMock.handlers.get("session_start")?.(
            { type: "session_start", reason: "startup" },
            ctxHandle.ctx,
          );
          await lockMock.handlers.get("before_agent_start")?.(
            { type: "before_agent_start" },
            ctxHandle.ctx,
          );
          await lockMock.handlers.get("agent_start")?.(
            { type: "agent_start" },
            ctxHandle.ctx,
          );
          await lockMock.handlers.get("turn_start")?.(
            { type: "turn_start", turnIndex: 0, timestamp: 0 },
            ctxHandle.ctx,
          );

          // Admit regular file, then swap target to a symlinked directory.
          expect(
            await lockMock.handlers.get("tool_call")?.(
              {
                type: "tool_call",
                toolCallId: "plan-swap-dir-1",
                toolName: "read",
                input: { path: "src/swap-target.ts" },
              },
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          unlinkSync(swapTarget);
          symlinkSync(outsideDir, swapTarget);

          const pinnedRead = lockMock.registeredTools.get("read");
          expect(pinnedRead).toBeDefined();
          let executionError: unknown;
          try {
            await pinnedRead!.execute(
              "plan-swap-dir-1",
              { path: "src/swap-target.ts" },
              undefined,
              undefined,
              ctxHandle.ctx as unknown as ExtensionToolContext,
            );
          } catch (error: unknown) {
            executionError = error;
          }
          expect(executionError).toBeInstanceOf(Error);
          expect((executionError as Error).message).toMatch(
            /Blocked planning read/i,
          );

          // Result hook must not even access event.input or touch disk.
          let inputReads = 0;
          const trappedErrorEvent = {
            type: "tool_result",
            toolCallId: "plan-swap-dir-1",
            toolName: "read",
            get input() {
              inputReads += 1;
              return { path: "src/swap-target.ts" };
            },
            content: [
              { type: "text", text: (executionError as Error).message },
            ],
            details: undefined,
            isError: true,
          };
          expect(
            await redirectMock.handlers.get("tool_result")?.(
              trappedErrorEvent,
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          expect(inputReads).toBe(0);
          expect(ctxHandle.notify).not.toHaveBeenCalled();

          // Also inert on a real directory swap after a successful read result.
          unlinkSync(swapTarget);
          mkdirSync(swapTarget);
          writeFileSync(join(swapTarget, "secret-dir-entry.txt"), "hidden\n");
          const successSwappedEvent = {
            type: "tool_result",
            toolCallId: "plan-swap-dir-2",
            toolName: "read",
            get input() {
              inputReads += 1;
              return { path: "src/swap-target.ts" };
            },
            content: [{ type: "text", text: "export const original = 1;\n" }],
            details: undefined,
            isError: false,
          };
          expect(
            await redirectMock.handlers.get("tool_result")?.(
              successSwappedEvent,
              ctxHandle.ctx,
            ),
          ).toBeUndefined();
          expect(inputReads).toBe(0);
          expect(ctxHandle.notify).not.toHaveBeenCalled();

          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            ctxHandle.ctx,
          );
        },
      );

      // 3. Failed planning launch also keeps readDirRedirect inert via owner
      //    pin alone (extension-scoped getFlag returns undefined).
      await _withLockEnvironment(
        {
          argv: ["node", "pi", "--mode", "rpc", "--magpie-plan-rpc", "bad"],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const lockMock = _createPlanningLockMockPi({
            [MAGPIE_PLAN_RPC_FLAG]: "bad",
          });
          const redirectMock = _createPlanningLockMockPi({});
          magpieModelLock(lockMock.pi);
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(0);
          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            _createPlanningLockContext({
              cwd: fixture.cwd,
              sessionDir: fixture.sessionDir,
            }).ctx,
          );
        },
      );

      // 4. Ordinary mode (including literal `-- --magpie-plan-rpc` lookalike)
      //    retains directory listing redirect behavior.
      await _withLockEnvironment(
        {
          argv: ["node", "pi", "--", "--magpie-plan-rpc", _PLAN_TOKEN],
          cwd: fixture.cwd,
          packageDir: fixture.packageDir,
        },
        async () => {
          const lockMock = _createPlanningLockMockPi();
          const redirectMock = _createPlanningLockMockPi({});
          magpieModelLock(lockMock.pi);
          readDirRedirect(redirectMock.pi);
          expect(redirectMock.getHandlerCount("tool_result")).toBe(1);
          const ctxHandle = _createPlanningLockContext({
            cwd: fixture.cwd,
            sessionDir: fixture.sessionDir,
            mode: "json",
          });
          const redirected = (await redirectMock.handlers.get("tool_result")?.(
            {
              type: "tool_result",
              toolCallId: "ordinary-dir-read",
              toolName: "read",
              input: { path: "src/swap-target.ts" },
              content: [{ type: "text", text: "EISDIR" }],
              details: undefined,
              isError: true,
            },
            ctxHandle.ctx,
          )) as {
            content?: Array<{ text?: string }>;
            details?: { readDirRedirect?: { entries: number } };
            isError?: boolean;
          };
          expect(redirected?.isError).toBe(false);
          expect(redirected?.content?.[0]?.text).toContain(
            "secret-dir-entry.txt",
          );
          expect(redirected?.details?.readDirRedirect?.entries).toBe(1);
          await lockMock.handlers.get("session_shutdown")?.(
            { type: "session_shutdown", reason: "quit" },
            ctxHandle.ctx,
          );
        },
      );
    } finally {
      fixture.cleanup();
    }
  });
});
