import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentSessionRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession.ts";
import type { FakeExtensionHarness } from "./bindSessionFixture.types.ts";
import {
  cleanupBindSessionTest,
  createStartedBindHarness,
} from "./bindSessionHarnessHelpers.ts";
import { emitVerifiedTurn, postChatPayload } from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _seedRealImportWorkspace(): Promise<{
  root: string;
  sessionDir: string;
  foreignFile: string;
  manager: SessionManager;
}> {
  const root = await mkdtemp(join(tmpdir(), "magpie-import-gate-"));
  const sessionDir = join(root, "sessions");
  const foreignDir = join(root, "foreign");
  await Promise.all([
    mkdir(sessionDir, { recursive: true }),
    mkdir(foreignDir, { recursive: true }),
  ]);
  const foreignFile = join(foreignDir, "foreign-import.jsonl");
  await writeFile(
    foreignFile,
    `${JSON.stringify({ type: "session", version: 3, id: "imp01", timestamp: new Date().toISOString(), cwd: root })}\n`,
    "utf8",
  );
  const manager = SessionManager.create(root, sessionDir);
  return { root, sessionDir, foreignFile, manager };
}

async function _restoreRealSessionManagerGate(
  manager: SessionManager,
): Promise<void> {
  const cleanup = await createStartedBindHarness();
  cleanup.ctxHandle.ctx["sessionManager"] = manager;
  await cleanup.ext.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    cleanup.ctxHandle.ctx,
  );
  await cleanup.handle.dispose();
}

function _createDetachedImportRuntime(
  options: Readonly<{
    manager: SessionManager;
    sessionFile: string | undefined;
    root: string;
  }>,
): AgentSessionRuntime {
  return new AgentSessionRuntime(
    // Narrow stub: importFromJsonl only reads sessionManager, file, and runner.
    {
      sessionManager: options.manager,
      sessionFile: options.sessionFile,
      extensionRunner: {
        hasHandlers: () => {
          return false;
        },
      },
    } as never,
    { cwd: options.root, agentDir: options.root } as never,
    async () => {
      throw new Error("createRuntime should not run");
    },
  );
}

async function _runStandaloneSummary(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    mode: "filtered" | "abandoned";
    emitTree?: boolean;
  }>,
): Promise<void> {
  const summaryHeaders: Record<string, string> = {};
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers: summaryHeaders },
    options.ctx,
  );
  if (options.mode === "filtered") {
    await postChatPayload({
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "branch summary" }],
      },
    });
  }
  if (options.emitTree === true) {
    await options.ext.emit(
      "session_tree",
      { type: "session_tree", newLeafId: "leaf-1", oldLeafId: "leaf-0" },
      options.ctx,
    );
  }
}

describe("bindSession import gate and standalone summary scoping", () => {
  it("blocks SessionManager.open after replacement teardown and restores it on clean quit", async () => {
    const openedPaths: string[] = [];
    class FakeSessionManager {
      static open(path: string): { path: string } {
        openedPaths.push(path);
        return { path };
      }
      getSessionDir(): string {
        return "/tmp/magpie-test-sessions";
      }
    }
    const { owner, ext, ctxHandle, reportError } =
      await createStartedBindHarness();
    ctxHandle.ctx["sessionManager"] = new FakeSessionManager();
    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    await ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "reload" },
      ctxHandle.ctx,
    );
    expect(() => {
      FakeSessionManager.open("/tmp/foreign/other.jsonl");
    }).toThrow(/replacement|relaunch Magpie/i);
    expect(openedPaths).toEqual([]);
    expect(owner.getFailure()?.code).toBe("session-replacement-failed");
    expect(reportError).toHaveBeenCalledTimes(1);

    const quitHarness = await createStartedBindHarness();
    quitHarness.ctxHandle.ctx["sessionManager"] = new FakeSessionManager();
    await quitHarness.ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      quitHarness.ctxHandle.ctx,
    );
    await quitHarness.handle.dispose();
    expect(FakeSessionManager.open("/tmp/after-quit.jsonl")).toEqual({
      path: "/tmp/after-quit.jsonl",
    });
  });

  it("rejects pinned AgentSessionRuntime.importFromJsonl before copying foreign files after detached reload", async () => {
    const { root, sessionDir, foreignFile, manager } =
      await _seedRealImportWorkspace();
    try {
      const { owner, ext, ctxHandle, reportError } =
        await createStartedBindHarness();
      ctxHandle.ctx["sessionManager"] = manager;
      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );
      const originalFile = manager.getSessionFile();
      const beforeFiles = await readdir(sessionDir);
      await ext.emit(
        "session_shutdown",
        { type: "session_shutdown", reason: "reload" },
        ctxHandle.ctx,
      );
      const detached = _createDetachedImportRuntime({
        manager,
        sessionFile: originalFile,
        root,
      });
      await expect(detached.importFromJsonl(foreignFile)).rejects.toThrow(
        /replacement|relaunch Magpie/i,
      );
      expect(await readdir(sessionDir)).toEqual(beforeFiles);
      expect(detached.session.sessionFile).toBe(originalFile);
      expect(owner.getFailure()?.code).toBe("session-replacement-failed");
      expect(reportError).toHaveBeenCalledTimes(1);
    } finally {
      await _restoreRealSessionManagerGate(manager);
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "filtered without session_tree",
      mode: "filtered" as const,
      emitTree: false,
    },
    {
      label: "filtered with session_tree",
      mode: "filtered" as const,
      emitTree: true,
    },
    {
      label: "abandoned without session_tree",
      mode: "abandoned" as const,
      emitTree: false,
    },
  ])(
    "accepts a healthy tagged primary turn after a $label standalone summary",
    async ({ mode, emitTree }) => {
      const { owner, ext, ctxHandle, handle } =
        await createStartedBindHarness();
      await _runStandaloneSummary({ ext, ctx: ctxHandle.ctx, mode, emitTree });
      expect(
        await ext.emit(
          "input",
          { type: "input", text: "next prompt" },
          ctxHandle.ctx,
        ),
      ).toEqual({ action: "continue" });
      await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
      const accepted = await emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "primary after summary" }],
        },
        outgoingPayload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "transformed primary" }],
        },
        promptTokens: 100,
      });
      expect(accepted).toBeUndefined();
      expect(owner.getFailure()).toBeUndefined();
      expect(handle.session.getSnapshot().lastVerifiedInput).toBe(100);
    },
  );

  it("scopes idle standalone summary headers as auxiliary even without input or session_tree hooks", async () => {
    const { owner, ext, ctxHandle, handle } = await createStartedBindHarness();
    let idle = true;
    ctxHandle.ctx["isIdle"] = () => {
      return idle;
    };
    await _runStandaloneSummary({
      ext,
      ctx: ctxHandle.ctx,
      mode: "abandoned",
      emitTree: false,
    });
    idle = false;
    const accepted = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "short primary" }],
      },
      outgoingPayload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "expanded primary payload" }],
      },
      promptTokens: 100,
    });
    expect(accepted).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(100);
  });

  it("still latches input-unverified when a primary turn's own header is filtered after a standalone summary", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await createStartedBindHarness({ mode: "json" });
    await _runStandaloneSummary({
      ext,
      ctx: ctxHandle.ctx,
      mode: "filtered",
      emitTree: true,
    });
    await ext.emit("input", { type: "input", text: "next" }, ctxHandle.ctx);
    await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
    const blocked = await emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      stripHeader: true,
      promptTokens: 100,
    });
    expect(blocked).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("input-unverified");
    expect(reportError).toHaveBeenCalledTimes(1);
  });
});
