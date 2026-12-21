import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Output } from "@avandar/aiviary-core";
import {
  AgentSessionRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import magpieModelLock from "../../../extensions/magpieModelLock.ts";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import {
  MAGPIE_RUNTIME_OWNER_SYMBOL,
  bindSession,
} from "../bindSession/bindSession.ts";
import { createSessionOwner } from "../session/session.ts";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import {
  assertFailedReloadBlocksForeignSwitch,
  isReadyStatus,
  seedSessionSwitchFiles,
  triggerReloadLatch,
  withRpcSession,
} from "./cliLockHelpers.ts";
import { createSyntheticPsPayload } from "./observations.ts";

const fixtures: CliFixture[] = [];

async function _buildFixture(
  options: Readonly<{
    initialResident?: "warm" | "cold";
    handlers?: Readonly<CliServerHandlers>;
  }> = {},
): Promise<CliFixture> {
  const fixture = await createCliFixture({
    initialResident: options.initialResident ?? "warm",
    handlers: options.handlers,
  });
  fixtures.push(fixture);
  return fixture;
}

type ImportMockHandler = (event: unknown, ctx: unknown) => unknown;

function _createImportEventRegistry(): {
  handlers: Map<string, ImportMockHandler>;
  on: (event: string, handler: ImportMockHandler) => () => void;
} {
  const handlerLists = new Map<string, ImportMockHandler[]>();
  const handlers = new Map<string, ImportMockHandler>();
  const syncEvent = (event: string): void => {
    const list = handlerLists.get(event) ?? [];
    if (list.length === 0) {
      handlers.delete(event);
      return;
    }
    handlers.set(event, async (payload, ctx) => {
      let lastResult: unknown;
      for (const item of list.slice()) {
        lastResult = await item(payload, ctx);
      }
      return lastResult;
    });
  };
  const on = (event: string, handler: ImportMockHandler): (() => void) => {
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

function _createFakePiForImport(): {
  pi: ExtensionAPI;
  handlers: Map<string, ImportMockHandler>;
} {
  const { handlers, on } = _createImportEventRegistry();
  // Third-party ExtensionAPI has dozens of methods unused by these hooks.
  const pi = {
    on,
    setModel: vi.fn(async () => {
      return true;
    }),
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => {
      return undefined;
    }),
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

function _createImportContext(
  manager: SessionManager,
): Record<string, unknown> {
  return {
    mode: "tui",
    model: {
      provider: MAGPIE_MODEL.provider,
      id: MAGPIE_MODEL.id,
      api: MAGPIE_MODEL.api,
      baseUrl: MAGPIE_MODEL.baseUrl,
      contextWindow: MAGPIE_MODEL.contextWindow,
      maxTokens: MAGPIE_MODEL.maxTokens,
      input: [MAGPIE_MODEL.input],
      compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
    },
    scopedModels: [],
    sessionManager: manager,
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    abort: vi.fn(),
    shutdown: vi.fn(),
  };
}

async function _restoreDetachedImportGlobals(
  options: Readonly<{
    ctx: Record<string, unknown>;
    originalFetch: typeof fetch;
    savedOwner: unknown;
  }>,
): Promise<void> {
  const { pi, handlers } = _createFakePiForImport();
  const quitHandle = bindSession({
    pi,
    owner: createSessionOwner(),
    check: vi.fn(async () => {
      return {
        ok: false as const,
        code: "absent-during-session" as const,
        failure: { available: false as const, message: "x", fix: "y" },
      };
    }),
    reportError: vi.fn(),
  });
  await handlers.get("session_before_switch")?.(
    { type: "session_before_switch", reason: "new" },
    options.ctx,
  );
  await quitHandle.dispose();
  globalThis.fetch = options.originalFetch;
  const store = globalThis as Record<PropertyKey, unknown>;
  if (options.savedOwner === undefined) {
    Reflect.deleteProperty(store, MAGPIE_RUNTIME_OWNER_SYMBOL);
  } else {
    store[MAGPIE_RUNTIME_OWNER_SYMBOL] = options.savedOwner;
  }
}

function _createImportRuntime(
  options: Readonly<{
    manager: SessionManager;
    sessionFile: string | undefined;
    project: string;
  }>,
): AgentSessionRuntime {
  return new AgentSessionRuntime(
    // Minimal third-party runtime stub: importFromJsonl reads only these keys.
    {
      sessionManager: options.manager,
      sessionFile: options.sessionFile,
      extensionRunner: {
        hasHandlers: () => {
          return false;
        },
      },
    } as never,
    // Minimal services stub for pinned AgentSessionRuntime constructor.
    { cwd: options.project, agentDir: options.project } as never,
    async () => {
      throw new Error("createRuntime should not run");
    },
  );
}

async function _runDetachedImportCheck(
  options: Readonly<{
    sessionDir: string;
    project: string;
    foreignFile: string;
  }>,
): Promise<void> {
  const store = globalThis as Record<PropertyKey, unknown>;
  const savedOwner = store[MAGPIE_RUNTIME_OWNER_SYMBOL];
  const originalFetch = globalThis.fetch;
  const errorSpy = vi.spyOn(Output, "error").mockImplementation(() => {});
  const { pi, handlers } = _createFakePiForImport();
  const manager = SessionManager.create(options.project, options.sessionDir);
  const ctx = _createImportContext(manager);
  store[MAGPIE_RUNTIME_OWNER_SYMBOL] = createSessionOwner();
  try {
    magpieModelLock(pi);
    const beforeFiles = (await readdir(options.sessionDir)).sort();
    const originalFile = manager.getSessionFile();
    await handlers.get("session_before_switch")?.(
      { type: "session_before_switch", reason: "new" },
      ctx,
    );
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "reload" },
      ctx,
    );
    const runtime = _createImportRuntime({
      manager,
      sessionFile: originalFile,
      project: options.project,
    });
    await expect(runtime.importFromJsonl(options.foreignFile)).rejects.toThrow(
      /replacement|relaunch Magpie/i,
    );
    expect((await readdir(options.sessionDir)).sort()).toEqual(beforeFiles);
    expect(runtime.session.sessionFile).toBe(originalFile);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  } finally {
    errorSpy.mockRestore();
    await _restoreDetachedImportGlobals({ ctx, originalFetch, savedOwner });
  }
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI detached reload confinement", () => {
  it("blocks opening a foreign bird session after magpieModelLock fails to reload from a healthy session", async () => {
    const fixture = await _buildFixture();
    const { sessionDir, foreignFile, reloadExt } =
      await seedSessionSwitchFiles(fixture);
    const markerPath = join(fixture.root, "fail-magpie-reload-confinement");

    await withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: isReadyStatus });
        await assertFailedReloadBlocksForeignSwitch({
          rpc,
          markerPath,
          sessionDir,
          foreignFile,
          expectedStderrFragment: "session replacement",
        });
      },
    });
  }, 45_000);

  it("blocks opening a foreign bird session after magpieModelLock fails to reload from a latched session", async () => {
    let dropResident = false;
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
      },
    });
    const { sessionDir, foreignFile, reloadExt } =
      await seedSessionSwitchFiles(fixture);
    const markerPath = join(fixture.root, "fail-magpie-reload-latched-switch");

    await withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: isReadyStatus });
        await triggerReloadLatch({
          rpc,
          onDrop: () => {
            dropResident = true;
          },
        });
        dropResident = false;
        await assertFailedReloadBlocksForeignSwitch({
          rpc,
          markerPath,
          sessionDir,
          foreignFile,
          expectedStderrFragment: "ollama ps",
        });
      },
    });
  }, 45_000);

  it("prevents pinned AgentSessionRuntime.importFromJsonl from copying a foreign file into Magpie history after detached reload", async () => {
    const fixture = await _buildFixture();
    const { sessionDir, foreignFile } = await seedSessionSwitchFiles(fixture);
    await _runDetachedImportCheck({
      sessionDir,
      project: fixture.project,
      foreignFile,
    });
  }, 30_000);
});
