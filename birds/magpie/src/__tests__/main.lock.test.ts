import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../runtime/session/buildStatus.ts";
import {
  assertLatchedChatBlocked,
  createMockPi,
  createPrescribedModel,
  installWireRequestRecorder,
  resetGlobalOwner,
} from "./mainLockCoreTestHelpers.ts";

type LockSwitchFixture = {
  sessionDir: string;
  targetCwd: string;
  packageDir: string;
  configDir: string;
  foreignSession: string;
  collidingSession: string;
};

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
    first: ReturnType<typeof createMockPi>;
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
  const activeModel = createPrescribedModel();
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

async function _assertReplacementRemainsLatched(
  sessionDir: string,
): Promise<void> {
  const second = createMockPi(
    vi.fn(async () => {
      return true;
    }),
  );
  const wireRequests = installWireRequestRecorder();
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
  await assertLatchedChatBlocked(wireRequests);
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
  const first = createMockPi(setModel);
  magpieModelLock(first.pi);
  const activeModel = createPrescribedModel({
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
    resetGlobalOwner();
    try {
      await _runLockSwitchAndLatchFlow(directory);
    } finally {
      globalThis.fetch = prevFetch;
      stderrSpy.mockRestore();
      process.exitCode = prevExitCode;
      resetGlobalOwner();
      if (prevPackageDir === undefined) {
        delete process.env["PI_PACKAGE_DIR"];
      } else {
        process.env["PI_PACKAGE_DIR"] = prevPackageDir;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
