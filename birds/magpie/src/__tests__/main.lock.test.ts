import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import { MAGPIE_MODEL } from "../model/MagpieModelHelpers/MagpieModelHelpers.ts";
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
  return { handlers, on };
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
