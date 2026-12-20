import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type { LockedModelCandidate } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
} from "../__tests__/observations.ts";
import { CHAT_COMPLETIONS_URL } from "../chatTransport/chatTransport.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import {
  BLOCKED_ASSISTANT_ERROR_MESSAGE,
  MAGPIE_RUNTIME_OWNER_SYMBOL,
  bindSession,
  getProcessSessionOwner,
} from "./bindSession.ts";
import type { BoundExtensionHandle } from "./bindSession.ts";
import { SESSION_IDLE_HEARTBEAT_MS, createSessionOwner } from "./session.ts";
import type { SessionCheckRequest, SessionOwner } from "./session.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "./status.ts";

type FakeEventHandler = (event: unknown, ctx: unknown) => unknown;

type Deferred<TValue> = {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (reason?: unknown) => void;
};

type FakeExtensionHarness = {
  pi: ExtensionAPI;
  handlers: Map<string, FakeEventHandler>;
  setModel: ReturnType<typeof vi.fn<(model: unknown) => Promise<boolean>>>;
  emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
};

type FakeContextOptions = {
  mode?: "tui" | "rpc" | "json" | "print";
  initialModel?: LockedModelCandidate | undefined;
  scopedModels?: ReadonlyArray<Readonly<{ model: LockedModelCandidate }>>;
  sessionDir?: string;
  signal?: AbortSignal;
};

type FakeContextHandle = {
  ctx: Record<string, unknown>;
  getModel: () => LockedModelCandidate | undefined;
  setActiveModel: (nextModel: LockedModelCandidate | undefined) => void;
  setSignal: (nextSignal: AbortSignal | undefined) => void;
  abort: ReturnType<typeof vi.fn<() => void>>;
  shutdown: ReturnType<typeof vi.fn<() => void>>;
  notify: ReturnType<typeof vi.fn<(message: string, type?: string) => void>>;
  setStatus: ReturnType<
    typeof vi.fn<(key: string, text: string | undefined) => void>
  >;
};

const activeHandles: BoundExtensionHandle[] = [];
const originalFetch = globalThis.fetch;

function _createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

function _createLockedModel(
  overrides: Readonly<Partial<LockedModelCandidate>> = {},
): LockedModelCandidate {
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

function _createForeignModel(): LockedModelCandidate {
  return {
    provider: "openai",
    id: "gpt-4o",
    api: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
    contextWindow: 128_000,
    maxTokens: 16_384,
    input: ["text"],
    compat: { maxTokensField: "max_tokens" },
  };
}

function _createResidentSnapshot(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): VerifiedResidentSnapshot {
  const checkedAtMs = overrides.checkedAtMs ?? FIXED_NOW_MS;
  const expiresAtMs = overrides.expiresAtMs ?? checkedAtMs + 600_000;
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    installedBytes: OBSERVED_INSTALLED_SIZE,
    size: SYNTHETIC_LOADED_SIZE,
    sizeVram: SYNTHETIC_LOADED_SIZE,
    contextLength: OBSERVED_CONTEXT_LENGTH,
    expiresAtMs,
    isIndefiniteLease: false,
    remainingMs: expiresAtMs - checkedAtMs,
    checkedAtMs,
    foreignCount: 0,
    foreignIdentities: [],
    acquired: false,
    hasLongerLease: false,
    warnings: [],
    runner: "mlx",
    ...overrides,
  };
}

function _healthyReadiness(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): ReadinessResult {
  return { ok: true, value: _createResidentSnapshot(overrides) };
}

function _failedReadiness(
  overrides: Readonly<{ message?: string; fix?: string }> = {},
): ReadinessResult {
  return {
    ok: false,
    code: "absent-during-session",
    failure: {
      available: false,
      message:
        overrides.message ??
        `Prescribed model ${MAGPIE_MODEL.id} is no longer resident in Ollama.`,
      fix:
        overrides.fix ??
        "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    },
  };
}

function _createFakeDispatcher(): {
  dispatcher: Dispatcher;
  close: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  const close = vi.fn(async () => {});
  return {
    dispatcher: { close } as unknown as Dispatcher,
    close,
  };
}

function _createFakeExtension(
  setModelImpl: (model: unknown) => Promise<boolean> = async () => {
    return true;
  },
): FakeExtensionHarness {
  const handlers = new Map<string, FakeEventHandler>();
  const setModel = vi.fn(setModelImpl);
  const pi = {
    on: (event: string, handler: FakeEventHandler) => {
      handlers.set(event, handler);
      return () => {
        if (handlers.get(event) === handler) {
          handlers.delete(event);
        }
      };
    },
    setModel,
  } as unknown as ExtensionAPI;

  return {
    pi,
    handlers,
    setModel,
    emit: async (event, payload, ctx) => {
      const handler = handlers.get(event);
      return handler === undefined ? undefined : await handler(payload, ctx);
    },
  };
}

function _createFakeContext(
  options: Readonly<FakeContextOptions> = {},
): FakeContextHandle {
  let activeModel =
    "initialModel" in options ? options.initialModel : _createLockedModel();
  let activeSignal = options.signal;
  const abort = vi.fn();
  const shutdown = vi.fn();
  const notify = vi.fn();
  const setStatus = vi.fn();
  const sessionDir = options.sessionDir ?? "/tmp/magpie-test-sessions";
  const ctx: Record<string, unknown> = {
    mode: options.mode ?? "rpc",
    get model() {
      return activeModel;
    },
    get signal() {
      return activeSignal;
    },
    scopedModels: options.scopedModels ?? [{ model: _createLockedModel() }],
    sessionManager: {
      getSessionDir: () => {
        return sessionDir;
      },
    },
    ui: { notify, setStatus },
    abort,
    shutdown,
  };
  return {
    ctx,
    getModel: () => {
      return activeModel;
    },
    setActiveModel: (nextModel) => {
      activeModel = nextModel;
    },
    setSignal: (nextSignal) => {
      activeSignal = nextSignal;
    },
    abort,
    shutdown,
    notify,
    setStatus,
  };
}

function _createAssistantMessage(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text: "OK" }],
    api: MAGPIE_MODEL.api,
    provider: MAGPIE_MODEL.provider,
    model: MAGPIE_MODEL.id,
    usage: {
      input: 100,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 105,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: FIXED_NOW_MS,
    ...overrides,
  };
}

function _extractRecordedFetchRequest(
  options: Readonly<{
    input: Parameters<typeof fetch>[0];
    init: RequestInit | undefined;
  }>,
): {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
} {
  const rawUrl =
    typeof options.input === "string"
      ? options.input
      : options.input instanceof URL
        ? options.input.href
        : options.input.url;
  const headers: Record<string, string> = {};
  new Headers(options.init?.headers).forEach((value, key) => {
    headers[key] = value;
  });
  const body =
    typeof options.init?.body === "string"
      ? options.init.body
      : options.init?.body instanceof Uint8Array
        ? new TextDecoder().decode(options.init.body)
        : undefined;
  return {
    url: new URL(rawUrl).pathname,
    method: options.init?.method ?? "GET",
    headers,
    body,
  };
}

function _installFakeChatFetch(): {
  requests: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
  }>;
} {
  const requests: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
  }> = [];
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    requests.push(_extractRecordedFetchRequest({ input, init }));
    return new Response(
      JSON.stringify({
        id: "cmpl-1",
        choices: [],
        usage: { prompt_tokens: 10 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { requests };
}

type StartedHarnessOptions = {
  mode?: "tui" | "rpc" | "json" | "print";
  check?: (request: Readonly<SessionCheckRequest>) => Promise<ReadinessResult>;
};

async function _createStartedBindHarness(
  options: Readonly<StartedHarnessOptions> = {},
): Promise<{
  owner: SessionOwner;
  ext: FakeExtensionHarness;
  ctxHandle: FakeContextHandle;
  handle: BoundExtensionHandle;
  check: ReturnType<
    typeof vi.fn<
      (request: Readonly<SessionCheckRequest>) => Promise<ReadinessResult>
    >
  >;
  reportError: ReturnType<typeof vi.fn>;
  onOneShotFailure: ReturnType<typeof vi.fn>;
}> {
  const owner = createSessionOwner();
  const check = vi.fn(
    options.check ??
      (async () => {
        return _healthyReadiness();
      }),
  );
  const reportError = vi.fn();
  const onOneShotFailure = vi.fn();
  const ext = _createFakeExtension();
  const ctxHandle = _createFakeContext({ mode: options.mode ?? "rpc" });
  const handle = _trackHandle(
    bindSession({
      pi: ext.pi,
      owner,
      check,
      createDispatcher: () => {
        return _createFakeDispatcher().dispatcher;
      },
      reportError,
      onOneShotFailure,
    }),
  );
  await ext.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    ctxHandle.ctx,
  );
  return {
    owner,
    ext,
    ctxHandle,
    handle,
    check,
    reportError,
    onOneShotFailure,
  };
}

async function _emitStreamChunks(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    promptTokens: number;
    chunkModels: ReadonlyArray<string | undefined>;
  }>,
): Promise<void> {
  const { ext, ctx, promptTokens, chunkModels } = options;
  await chunkModels.reduce(async (chain, chunkModel, index) => {
    await chain;
    const isLast = index === chunkModels.length - 1;
    const data: Record<string, unknown> = isLast
      ? {
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 5,
            total_tokens: promptTokens + 5,
          },
        }
      : { choices: [{ delta: { content: "hi" } }], usage: null };
    if (chunkModel !== undefined) {
      data["model"] = chunkModel;
    }
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data,
      },
      ctx,
    );
  }, Promise.resolve());
}

async function _emitVerifiedTurn(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    content?: string;
    promptTokens?: number;
    chunkModels?: ReadonlyArray<string | undefined>;
    messageOverrides?: Readonly<Record<string, unknown>>;
  }>,
): Promise<unknown> {
  const promptTokens = options.promptTokens ?? 100;
  const payload = {
    model: MAGPIE_MODEL.id,
    messages: [{ role: "user", content: options.content ?? "turn" }],
  };
  await options.ext.emit(
    "before_provider_request",
    { type: "before_provider_request", payload },
    options.ctx,
  );
  await options.ext.emit(
    "after_provider_response",
    { type: "after_provider_response", status: 200, headers: {} },
    options.ctx,
  );
  await _emitStreamChunks({
    ext: options.ext,
    ctx: options.ctx,
    promptTokens,
    chunkModels: options.chunkModels ?? [undefined],
  });
  const baseMessage = _createAssistantMessage(options.messageOverrides);
  const usage = {
    ...(baseMessage["usage"] as Record<string, unknown>),
    input: promptTokens,
    totalTokens: promptTokens + 5,
  };
  return await options.ext.emit(
    "message_end",
    { type: "message_end", message: { ...baseMessage, usage } },
    options.ctx,
  );
}

function _trackHandle(handle: BoundExtensionHandle): BoundExtensionHandle {
  activeHandles.push(handle);
  return handle;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    activeHandles.splice(0).map((handle) => {
      return handle.dispose();
    }),
  );
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, MAGPIE_RUNTIME_OWNER_SYMBOL);
});

describe("getProcessSessionOwner", () => {
  it("shares one process-wide SessionOwner via Symbol.for(avandar.magpie.runtime.v1)", () => {
    const firstOwner = getProcessSessionOwner();
    const secondOwner = getProcessSessionOwner();
    expect(firstOwner).toBe(secondOwner);
    expect(
      (globalThis as Record<PropertyKey, unknown>)[MAGPIE_RUNTIME_OWNER_SYMBOL],
    ).toBe(firstOwner);
  });
});

describe("bindSession", () => {
  it("gates input, agent, tools, and chat until session_start restores and verifies the resident", async () => {
    const { requests } = _installFakeChatFetch();
    const owner = createSessionOwner();
    const startDeferred = _createDeferred<ReadinessResult>();
    const check = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      if (request.phase === "start") {
        return await startDeferred.promise;
      }
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const ext = _createFakeExtension();
    const ctxHandle = _createFakeContext({ mode: "rpc" });

    _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
      }),
    );

    // Before session_start: everything is gated.
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "early", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
    expect(
      await ext.emit(
        "tool_call",
        { type: "tool_call", toolCallId: "t1", toolName: "read", input: {} },
        ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
    expect(ctxHandle.abort).toHaveBeenCalledTimes(1);
    await ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      ctxHandle.ctx,
    );
    expect(ctxHandle.abort).toHaveBeenCalledTimes(2);
    await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
    expect(ctxHandle.abort).toHaveBeenCalledTimes(3);
    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "early" }],
        }),
      }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);

    // During session_start: blocked, then waiting; input remains blocked.
    const startPromise = ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    expect(ctxHandle.setStatus).toHaveBeenCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(ctxHandle.setStatus).toHaveBeenCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("waiting"),
    );
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "still starting", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });

    // Once verified: input opens and ready status appears.
    startDeferred.resolve(_healthyReadiness());
    await startPromise;
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "start" }),
    );
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · ?/131072 · 22.0 GiB`,
    );
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "hello", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
    expect(reportError).not.toHaveBeenCalled();
  });

  it("holds a reentrancy guard through recursive model_select and calls setModel once", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const ctxHandle = _createFakeContext({
      mode: "rpc",
      initialModel: _createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }),
      scopedModels: [{ model: _createLockedModel() }],
    });
    const ext = _createFakeExtension(async (model) => {
      const candidate = model as LockedModelCandidate;
      ctxHandle.setActiveModel(candidate);
      await ext.emit(
        "model_select",
        {
          type: "model_select",
          model: candidate,
          previousModel: _createForeignModel(),
          source: "set",
        },
        ctxHandle.ctx,
      );
      return true;
    });

    _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "resume" },
      ctxHandle.ctx,
    );

    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(owner.getFailure()).toBeUndefined();
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "ok", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
  });

  it("latches when nested model_select drifts ctx.model away before setModel returns", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const driftedModel = _createLockedModel({
      baseUrl: "http://127.0.0.1:9999/v1",
    });
    const ctxHandle = _createFakeContext({
      mode: "rpc",
      initialModel: _createForeignModel(),
      scopedModels: [{ model: _createLockedModel() }],
    });
    const ext = _createFakeExtension(async () => {
      ctxHandle.setActiveModel(driftedModel);
      await ext.emit(
        "model_select",
        {
          type: "model_select",
          model: driftedModel,
          previousModel: _createForeignModel(),
          source: "set",
        },
        ctxHandle.ctx,
      );
      return true;
    });

    _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    expect(ext.setModel).toHaveBeenCalledTimes(1);
    expect(check).not.toHaveBeenCalled();
    expect(owner.getFailure()).toBeDefined();
    expect(ctxHandle.notify).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "blocked", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
  });

  it.each([
    {
      label: "missing candidate",
      scopedModels: [] as ReadonlyArray<
        Readonly<{ model: LockedModelCandidate }>
      >,
      setModel: async () => {
        return true;
      },
      expectedSetModelCalls: 0,
    },
    {
      label: "same-ID wrong-endpoint candidate only",
      scopedModels: [
        { model: _createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }) },
      ],
      setModel: async () => {
        return true;
      },
      expectedSetModelCalls: 0,
    },
    {
      label: "setter refusal",
      scopedModels: [{ model: _createLockedModel() }],
      setModel: async () => {
        return false;
      },
      expectedSetModelCalls: 1,
    },
    {
      label: "setter rejection",
      scopedModels: [{ model: _createLockedModel() }],
      setModel: async () => {
        throw new Error("auth failure");
      },
      expectedSetModelCalls: 1,
    },
    {
      label: "setter lying about success",
      scopedModels: [{ model: _createLockedModel() }],
      setModel: async () => {
        return true;
      },
      expectedSetModelCalls: 1,
    },
  ])(
    "latches failure on $label and never clears latch on later model_select",
    async ({ scopedModels, setModel, expectedSetModelCalls }) => {
      const owner = createSessionOwner();
      const check = vi.fn(async () => {
        return _healthyReadiness();
      });
      const fakeDispatcher = _createFakeDispatcher();
      const reportError = vi.fn();
      const ctxHandle = _createFakeContext({
        mode: "rpc",
        initialModel: _createForeignModel(),
        scopedModels,
      });
      const ext = _createFakeExtension(setModel);

      _trackHandle(
        bindSession({
          pi: ext.pi,
          owner,
          check,
          createDispatcher: () => {
            return fakeDispatcher.dispatcher;
          },
          reportError,
        }),
      );

      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );

      expect(ext.setModel).toHaveBeenCalledTimes(expectedSetModelCalls);
      expect(check).not.toHaveBeenCalled();
      expect(owner.getFailure()).toBeDefined();
      expect(ctxHandle.notify).toHaveBeenCalled();
      expect(reportError).toHaveBeenCalledTimes(1);

      // Even if a later model_select switches to the valid model, latch stays.
      const validModel = _createLockedModel();
      ctxHandle.setActiveModel(validModel);
      await ext.emit(
        "model_select",
        {
          type: "model_select",
          model: validModel,
          previousModel: _createForeignModel(),
          source: "set",
        },
        ctxHandle.ctx,
      );

      expect(owner.getFailure()).toBeDefined();
      expect(
        await ext.emit(
          "input",
          { type: "input", text: "still blocked", source: "rpc" },
          ctxHandle.ctx,
        ),
      ).toEqual({ action: "handled" });
      expect(
        await ext.emit(
          "tool_call",
          { type: "tool_call", toolCallId: "t1", toolName: "bash", input: {} },
          ctxHandle.ctx,
        ),
      ).toMatchObject({ block: true });
    },
  );

  it("aborts and latches immediately when the model drifts during generation", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    const ext = _createFakeExtension();

    _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "hi" }],
        },
      },
      ctxHandle.ctx,
    );

    const drifted = _createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" });
    ctxHandle.setActiveModel(drifted);
    await ext.emit(
      "model_select",
      {
        type: "model_select",
        model: drifted,
        previousModel: _createLockedModel(),
        source: "set",
      },
      ctxHandle.ctx,
    );

    expect(owner.getFailure()).toBeDefined();
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(
      await ext.emit(
        "tool_call",
        { type: "tool_call", toolCallId: "t2", toolName: "write", input: {} },
        ctxHandle.ctx,
      ),
    ).toMatchObject({ block: true });
  });

  it("reserves on before_provider_request, completes on assistant message_end, and replaces failed post-checks", async () => {
    const owner = createSessionOwner();
    let failComplete = false;
    const phases: string[] = [];
    const check = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      phases.push(request.phase);
      if (request.phase === "complete" && failComplete) {
        return _failedReadiness({
          message: "Resident evicted after response.",
        });
      }
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const onOneShotFailure = vi.fn();
    const ctxHandle = _createFakeContext({ mode: "json" });
    const ext = _createFakeExtension();

    _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
        onOneShotFailure,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // Non-assistant message_end is ignored without calling complete().
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: { role: "user", content: "hi", timestamp: 1 },
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(phases).toEqual(["start"]);

    // Turn 1: healthy request and verified stream succeed at message_end.
    expect(
      await ext.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "turn 1" }],
          },
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [{ index: 0, delta: { content: "OK" } }],
          usage: null,
        },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
          },
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: _createAssistantMessage() },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(phases).toEqual(["start", "complete"]);
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 100/131072 · 22.0 GiB`,
    );

    // Turn 2: ordinary error message releases reservation without latching.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "turn 2" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: _createAssistantMessage({
            stopReason: "error",
            content: [],
            errorMessage: "temporary socket reset",
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(phases).toEqual(["start", "complete"]);

    // Turn 3: post-check failure replaces verified assistant with empty error.
    failComplete = true;
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "turn 3" }],
        },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
          },
        },
      },
      ctxHandle.ctx,
    );
    const toolCallMessage = _createAssistantMessage({
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
    });
    const replaced = await ext.emit(
      "message_end",
      { type: "message_end", message: toolCallMessage },
      ctxHandle.ctx,
    );

    expect(replaced).toEqual({
      message: {
        ...toolCallMessage,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledWith({
      command: "magpie",
      message: "Resident evicted after response.",
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(ctxHandle.shutdown).not.toHaveBeenCalled();
  });

  it.each(["json", "print", "rpc", "tui"] as const)(
    "invokes onOneShotFailure for json/print only and never shuts down %s sessions",
    async (mode) => {
      const owner = createSessionOwner();
      const check = vi.fn(async () => {
        return _failedReadiness();
      });
      const fakeDispatcher = _createFakeDispatcher();
      const onOneShotFailure = vi.fn();
      const reportError = vi.fn();
      const ctxHandle = _createFakeContext({ mode });
      const ext = _createFakeExtension();

      const handle = _trackHandle(
        bindSession({
          pi: ext.pi,
          owner,
          check,
          createDispatcher: () => {
            return fakeDispatcher.dispatcher;
          },
          reportError,
          onOneShotFailure,
        }),
      );

      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(ctxHandle.shutdown).not.toHaveBeenCalled();
      if (mode === "json" || mode === "print") {
        expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      } else {
        expect(onOneShotFailure).not.toHaveBeenCalled();
      }
      await handle.dispose();
    },
  );

  it("keeps a healthy session running on a cancelled foreign switch and cleans up on shutdown or interrupted replacement", async () => {
    vi.useFakeTimers();
    const { requests } = _installFakeChatFetch();
    const owner: SessionOwner = createSessionOwner();
    const firstCheckDeferred = _createDeferred<ReadinessResult>();
    let firstIdleSignal: AbortSignal | undefined;
    const firstCheck = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      if (request.phase === "idle") {
        firstIdleSignal = request.signal;
        return await firstCheckDeferred.promise;
      }
      return _healthyReadiness();
    });
    const firstDispatcher = _createFakeDispatcher();
    const firstExt = _createFakeExtension();
    const firstCtx = _createFakeContext({ mode: "rpc" });

    _trackHandle(
      bindSession({
        pi: firstExt.pi,
        owner,
        check: firstCheck,
        createDispatcher: () => {
          return firstDispatcher.dispatcher;
        },
        assertSession: async () => {
          throw new Error("outside session directory");
        },
        reportError: vi.fn(),
      }),
    );

    await firstExt.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      firstCtx.ctx,
    );

    // Cancelled foreign switch must NOT dispose or clear status.
    expect(
      await firstExt.emit(
        "session_before_switch",
        {
          type: "session_before_switch",
          reason: "resume",
          targetSessionFile: "/tmp/foreign/other.jsonl",
        },
        firstCtx.ctx,
      ),
    ).toEqual({ cancel: true });
    expect(firstDispatcher.close).not.toHaveBeenCalled();
    expect(firstCtx.setStatus).not.toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      undefined,
    );

    // Advance 2m so the single idle heartbeat fires and stays in-flight.
    vi.advanceTimersByTime(SESSION_IDLE_HEARTBEAT_MS);
    expect(firstIdleSignal).toBeDefined();
    expect(firstIdleSignal?.aborted).toBe(false);

    // Interrupted shutdown: replacement claims owner without prior shutdown.
    const secondCheck = vi.fn(async () => {
      return _healthyReadiness();
    });
    const secondDispatcher = _createFakeDispatcher();
    const secondExt = _createFakeExtension();
    const secondCtx = _createFakeContext({ mode: "rpc" });

    const secondHandle = _trackHandle(
      bindSession({
        pi: secondExt.pi,
        owner,
        check: secondCheck,
        createDispatcher: () => {
          return secondDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    expect(firstIdleSignal?.aborted).toBe(true);
    expect(firstDispatcher.close).toHaveBeenCalledTimes(1);
    expect(firstExt.handlers.size).toBe(0);

    // Late resolution from the replaced session cannot update status/latch.
    const statusCallsBeforeLate = firstCtx.setStatus.mock.calls.length;
    firstCheckDeferred.resolve(_failedReadiness());
    await Promise.resolve();
    await Promise.resolve();
    expect(firstCtx.setStatus.mock.calls.length).toBe(statusCallsBeforeLate);
    expect(owner.getFailure()).toBeUndefined();

    // Replacement session starts with one timer and cleans up on shutdown.
    await secondExt.emit(
      "session_start",
      { type: "session_start", reason: "reload" },
      secondCtx.ctx,
    );
    expect(vi.getTimerCount()).toBe(1);

    await secondExt.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit" },
      secondCtx.ctx,
    );
    expect(secondDispatcher.close).toHaveBeenCalledTimes(1);
    expect(secondCtx.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      undefined,
    );
    expect(secondExt.handlers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Restored globalThis.fetch works after shutdown.
    await globalThis.fetch(CHAT_COMPLETIONS_URL, { method: "GET" });
    expect(requests).toHaveLength(1);
    await secondHandle.dispose();
  });

  it("blocks provider chat traffic across a fresh replacement instance after a latched failure", async () => {
    const { requests } = _installFakeChatFetch();
    const owner = createSessionOwner();
    const firstDispatcher = _createFakeDispatcher();
    const firstExt = _createFakeExtension();
    const firstCtx = _createFakeContext({ mode: "rpc" });

    _trackHandle(
      bindSession({
        pi: firstExt.pi,
        owner,
        check: vi.fn(async () => {
          return _failedReadiness();
        }),
        createDispatcher: () => {
          return firstDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    await firstExt.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      firstCtx.ctx,
    );
    await firstExt.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "reload" },
      firstCtx.ctx,
    );

    const secondDispatcher = _createFakeDispatcher();
    const secondCheck = vi.fn(async () => {
      return _healthyReadiness();
    });
    const secondExt = _createFakeExtension();
    const secondCtx = _createFakeContext({ mode: "rpc" });

    const secondHandle = _trackHandle(
      bindSession({
        pi: secondExt.pi,
        owner,
        check: secondCheck,
        createDispatcher: () => {
          return secondDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    await secondExt.emit(
      "session_start",
      { type: "session_start", reason: "reload" },
      secondCtx.ctx,
    );

    expect(secondCheck).not.toHaveBeenCalled();
    expect(secondCtx.setStatus).toHaveBeenCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    expect(
      await secondExt.emit(
        "input",
        { type: "input", text: "after reload", source: "rpc" },
        secondCtx.ctx,
      ),
    ).toEqual({ action: "handled" });
    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "after reload" }],
        }),
      }),
    ).rejects.toThrow();
    expect(
      requests.filter(({ url }) => {
        return url === "/v1/chat/completions";
      }),
    ).toHaveLength(0);

    await secondHandle.dispose();
  });

  it("latches invalid provider payloads and releases dangling reservations on agent_settled", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    const ext = _createFakeExtension();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // Reserve a valid turn then settle without message_end: releases cleanly.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "aborted early" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(handle.session.getSnapshot().isGenerating).toBe(true);
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctxHandle.ctx,
    );
    expect(handle.session.getSnapshot().isGenerating).toBe(false);
    expect(owner.getFailure()).toBeUndefined();

    // Invalid payload latches, aborts, and reports sanitized error.
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: { bad: true } },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeDefined();
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    await handle.dispose();
  });

  it.each(["quit", "reload", "resume", "new", "fork"] as const)(
    "cleans up only its own resources on session_shutdown(%s) without clearing process failure",
    async (reason) => {
      vi.useFakeTimers();
      const owner = createSessionOwner();
      const firstDispatcher = _createFakeDispatcher();
      const firstExt = _createFakeExtension();
      const firstCtx = _createFakeContext({ mode: "rpc" });

      _trackHandle(
        bindSession({
          pi: firstExt.pi,
          owner,
          check: vi.fn(async () => {
            return _failedReadiness();
          }),
          createDispatcher: () => {
            return firstDispatcher.dispatcher;
          },
          reportError: vi.fn(),
        }),
      );

      await firstExt.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        firstCtx.ctx,
      );
      expect(owner.getFailure()).toBeDefined();

      await firstExt.emit(
        "session_shutdown",
        { type: "session_shutdown", reason },
        firstCtx.ctx,
      );
      expect(firstDispatcher.close).toHaveBeenCalledTimes(1);
      expect(firstCtx.setStatus).toHaveBeenLastCalledWith(
        MAGPIE_RUNTIME_STATUS_KEY,
        undefined,
      );
      expect(firstExt.handlers.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(owner.getFailure()).toBeDefined();
    },
  );

  it("stays fail-closed when ctx.ui.notify throws on switch, lock failure, and agent start", async () => {
    const owner = createSessionOwner();
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const ctxHandle = _createFakeContext({
      mode: "rpc",
      initialModel: _createForeignModel(),
      scopedModels: [],
    });
    ctxHandle.notify.mockImplementation(() => {
      throw new Error("Extension runner invalidated");
    });
    const ext = _createFakeExtension();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        assertSession: async () => {
          throw new Error("outside session directory");
        },
        reportError,
      }),
    );

    // Unconfined switch and failed assertion must still return cancel: true.
    expect(
      await ext.emit(
        "session_before_switch",
        { type: "session_before_switch", reason: "resume" },
        ctxHandle.ctx,
      ),
    ).toEqual({ cancel: true });
    expect(
      await ext.emit(
        "session_before_switch",
        {
          type: "session_before_switch",
          reason: "resume",
          targetSessionFile: "/tmp/foreign.jsonl",
        },
        ctxHandle.ctx,
      ),
    ).toEqual({ cancel: true });

    // Lock restoration failure must still latch and abort when notify throws.
    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(ctxHandle.abort).toHaveBeenCalled();

    // Agent run must still abort even when notify throws.
    const abortsBeforeRun = ctxHandle.abort.mock.calls.length;
    await ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      ctxHandle.ctx,
    );
    expect(ctxHandle.abort.mock.calls.length).toBeGreaterThan(abortsBeforeRun);
    await handle.dispose();
  });

  it("notifies with the mid-generation drift message and latches steering input drift", async () => {
    const owner = createSessionOwner();
    const fakeDispatcher = _createFakeDispatcher();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    const ext = _createFakeExtension();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "streaming turn" }],
        },
      },
      ctxHandle.ctx,
    );

    // Steering input arriving while generating with drifted model latches.
    ctxHandle.setActiveModel(
      _createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }),
    );
    expect(
      await ext.emit(
        "input",
        {
          type: "input",
          text: "steer",
          source: "rpc",
          streamingBehavior: "steer",
        },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
    expect(ext.setModel).not.toHaveBeenCalled();
    expect(owner.getFailure()?.code).toBe("model-drift-during-generation");
    expect(ctxHandle.notify).toHaveBeenCalledWith(
      expect.stringContaining("aborted generation"),
      "error",
    );
    await handle.dispose();
  });

  it("isolates synchronous throws from unsubscribe and dispatcher.close during shutdown", async () => {
    _installFakeChatFetch();
    const unwrappedFetch = globalThis.fetch;
    const owner = createSessionOwner();
    const closeSpy = vi.fn(() => {
      throw new Error("sync close failure");
    });
    const unsubscribeCalls: string[] = [];
    const handlers = new Map<string, FakeEventHandler>();
    let registrationIndex = 0;
    const pi = {
      on: (event: string, handler: FakeEventHandler) => {
        handlers.set(event, handler);
        const currentIndex = registrationIndex;
        registrationIndex += 1;
        return () => {
          unsubscribeCalls.push(event);
          if (currentIndex === 0) {
            throw new Error("first unsubscribe threw");
          }
          handlers.delete(event);
        };
      },
      setModel: vi.fn(async () => {
        return true;
      }),
    } as unknown as ExtensionAPI;

    const ctxHandle = _createFakeContext({ mode: "rpc" });
    bindSession({
      pi,
      owner,
      check: vi.fn(async () => {
        return _healthyReadiness();
      }),
      createDispatcher: () => {
        return { close: closeSpy } as unknown as Dispatcher;
      },
      reportError: vi.fn(),
    });

    await handlers.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );
    await expect(
      handlers.get("session_shutdown")?.(
        { type: "session_shutdown", reason: "quit" },
        ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();

    expect(unsubscribeCalls.length).toBeGreaterThan(2);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toBe(unwrappedFetch);
    expect(owner.getCurrent()).toBeUndefined();
  });

  it("rolls back ownership, handlers, and dispatcher while keeping the admission gate closed if bindSession setup throws", async () => {
    const { requests } = _installFakeChatFetch();
    const unwrappedFetch = globalThis.fetch;
    const owner = createSessionOwner();
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const unsubscribed: string[] = [];
    let count = 0;
    const failingPi = {
      on: (event: string) => {
        count += 1;
        if (count === 3) {
          throw new Error("registration failure");
        }
        return () => {
          unsubscribed.push(event);
        };
      },
      setModel: vi.fn(async () => {
        return true;
      }),
    } as unknown as ExtensionAPI;

    expect(() => {
      bindSession({
        pi: failingPi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
      });
    }).toThrow("registration failure");

    await Promise.resolve();
    expect(owner.getCurrent()).toBeUndefined();
    expect(unsubscribed).toHaveLength(2);
    expect(fakeDispatcher.close).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toBe(unwrappedFetch);
    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "after failed bind" }],
        }),
      }),
    ).rejects.toThrow(/relaunch Magpie|replacement|bind/i);
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it("resets raw usage on after_provider_response, filters provider_stream_event identity, and reconciles cache splits and threshold boundaries", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const onOneShotFailure = vi.fn();
    const ctxHandle = _createFakeContext({ mode: "json" });
    const ext = _createFakeExtension();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
        onOneShotFailure,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // Build a payload whose exact compact JSON code point count is 40000
    // so estimateInput(payload) === 10000 exactly.
    const basePayload = { messages: [{ role: "user", content: "" }] };
    const baseLength = Array.from(JSON.stringify(basePayload)).length;
    const exact10kPayload = {
      messages: [{ role: "user", content: "a".repeat(40_000 - baseLength) }],
    };

    // Turn 1: stale malformed chunk from a 503 attempt is cleared by
    // after_provider_response; wrong provider/api/model events are ignored;
    // intermediate usage: null does not fail; split 5001+1500+500=7001 passes!
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: exact10kPayload },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: { usage: { prompt_tokens: "stale-bad-attempt" } },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    // Ignored foreign provider / api / model events must not pollute observe().
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: "openai",
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: { usage: { prompt_tokens: 1 } },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: "anthropic-messages",
        model: MAGPIE_MODEL.id,
        data: { usage: { prompt_tokens: 1 } },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: "other-model",
        data: { usage: { prompt_tokens: 1 } },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: { choices: [{ delta: { content: "hi" } }], usage: null },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 7001,
            completion_tokens: 4,
            total_tokens: 7005,
          },
        },
      },
      ctxHandle.ctx,
    );
    const acceptedSplit = await ext.emit(
      "message_end",
      {
        type: "message_end",
        message: _createAssistantMessage({
          stopReason: "length",
          usage: {
            input: 5001,
            output: 4,
            cacheRead: 1500,
            cacheWrite: 500,
            totalTokens: 7005,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        }),
      },
      ctxHandle.ctx,
    );
    expect(acceptedSplit).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 7001/131072 · 22.0 GiB`,
    );

    // Turn 2: fully cached turn (input=0, cacheRead=10000, cacheWrite=0).
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: exact10kPayload },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 2,
            total_tokens: 10_002,
          },
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: _createAssistantMessage({
            usage: {
              input: 0,
              output: 2,
              cacheRead: 10_000,
              cacheWrite: 0,
              totalTokens: 10_002,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 10000/131072 · 22.0 GiB`,
    );

    // Turn 3: exact boundary (estimate=10000, reported=7000, shortfall=3000).
    const secret = "PRIVATE_UNIT_PROMPT_SENTINEL_777";
    const truncatedPayload = {
      messages: [
        {
          role: "user",
          content: `${secret}${"b".repeat(40_000 - baseLength - secret.length)}`,
        },
      ],
    };
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: truncatedPayload },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 7000,
            completion_tokens: 5,
            total_tokens: 7005,
          },
        },
      },
      ctxHandle.ctx,
    );
    const badToolMessage = _createAssistantMessage({
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Streamed text" },
        { type: "toolCall", id: "w1", name: "write", arguments: {} },
      ],
      usage: {
        input: 5000,
        output: 5,
        cacheRead: 1500,
        cacheWrite: 500,
        totalTokens: 7005,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const replaced = await ext.emit(
      "message_end",
      { type: "message_end", message: badToolMessage },
      ctxHandle.ctx,
    );

    expect(replaced).toEqual({
      message: {
        ...badToolMessage,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("possible-input-truncation");
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledTimes(1);
    const reported = reportError.mock.calls[0]?.[0] as {
      command: string;
      message: string;
      fix: string;
    };
    expect(reported.command).toBe("magpie");
    expect(reported.message).toContain("possible input truncation");
    expect(reported.message).toContain("10000");
    expect(reported.message).toContain("7000");
    expect(reported.message).toContain("131072");
    expect(reported.message).toContain("3000");
    expect(reported.message).not.toContain(secret);
    expect(reported.fix).toContain("shorter fresh session");
    // Only start + 2 accepted completes ran; rejected turn 3 skipped complete.
    expect(check).toHaveBeenCalledTimes(3);
    await handle.dispose();
  });

  it.each([
    {
      label: "missing final usage after null intermediate",
      frames: [{ choices: [{ delta: { content: "hi" } }], usage: null }],
      usage: {
        input: 0,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
      },
    },
    {
      label: "malformed raw usage",
      frames: [{ choices: [], usage: { prompt_tokens: "bad" } }],
      usage: {
        input: 100,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 102,
      },
    },
    {
      label: "conflicting raw vs reconstructed usage",
      frames: [
        {
          choices: [],
          usage: { prompt_tokens: 150, completion_tokens: 2 },
        },
      ],
      usage: {
        input: 100,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 102,
      },
    },
  ])(
    "rejects $label with input unverified diagnostics",
    async ({ frames, usage }) => {
      const owner = createSessionOwner();
      const check = vi.fn(async () => {
        return _healthyReadiness();
      });
      const fakeDispatcher = _createFakeDispatcher();
      const reportError = vi.fn();
      const ctxHandle = _createFakeContext({ mode: "json" });
      const ext = _createFakeExtension();

      const handle = _trackHandle(
        bindSession({
          pi: ext.pi,
          owner,
          check,
          createDispatcher: () => {
            return fakeDispatcher.dispatcher;
          },
          reportError,
          onOneShotFailure: vi.fn(),
        }),
      );

      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );
      await ext.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "verify usage" }],
          },
        },
        ctxHandle.ctx,
      );
      await ext.emit(
        "after_provider_response",
        { type: "after_provider_response", status: 200, headers: {} },
        ctxHandle.ctx,
      );
      await frames.reduce(async (chain, data) => {
        await chain;
        await ext.emit(
          "provider_stream_event",
          {
            type: "provider_stream_event",
            provider: MAGPIE_MODEL.provider,
            api: MAGPIE_MODEL.api,
            model: MAGPIE_MODEL.id,
            data,
          },
          ctxHandle.ctx,
        );
      }, Promise.resolve());

      const originalMessage = _createAssistantMessage({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
        usage: {
          ...usage,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
      });
      const replaced = await ext.emit(
        "message_end",
        { type: "message_end", message: originalMessage },
        ctxHandle.ctx,
      );

      expect(replaced).toEqual({
        message: {
          ...originalMessage,
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
        },
      });
      expect(owner.getFailure()?.code).toBe("input-unverified");
      const reported = reportError.mock.calls[0]?.[0] as {
        message: string;
        fix: string;
      };
      expect(reported.message).toContain("input unverified");
      expect(reported.message).toContain("131072");
      // Only start ran; post-chat complete() never executed.
      expect(check).toHaveBeenCalledTimes(1);
      await handle.dispose();
    },
  );

  it("tracks ordinary transport errors separately, clears on recovery, marks unrecovered one-shot nonzero at agent_settled, and clears accounting on compaction", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const onOneShotFailure = vi.fn();
    const ctxHandle = _createFakeContext({ mode: "json" });
    const ext = _createFakeExtension();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
        onOneShotFailure,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // 1. Ordinary transport error followed by verified recovery stays exit 0.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "retry me" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: _createAssistantMessage({
            stopReason: "error",
            content: [],
            errorMessage: "Connection error.",
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(onOneShotFailure).not.toHaveBeenCalled();

    // Recovery attempt succeeds:
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "retry me" }],
        },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
          },
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: _createAssistantMessage() },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );
    expect(onOneShotFailure).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();

    // 2. Compaction clears any pending accounting counts cleanly.
    handle.accounting.begin({
      messages: [{ role: "user", content: "stale before compact" }],
    });
    await ext.emit(
      "session_compact",
      { type: "session_compact", reason: "manual", willRetry: false },
      ctxHandle.ctx,
    );
    expect(
      handle.accounting.finish({ input: 10, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // 3. Unrecovered transport error marks one-shot nonzero at agent_settled
    // without latching the session.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "fail transport" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: _createAssistantMessage({
            stopReason: "error",
            content: [],
            errorMessage: "socket hang up",
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(onOneShotFailure).not.toHaveBeenCalled();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    await handle.dispose();
  });

  it("checks ownership again after session.complete() renewal before accepting a verified response", async () => {
    const owner = createSessionOwner();
    const completeDeferred = _createDeferred<ReadinessResult>();
    const check = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      if (request.phase === "complete") {
        return await completeDeferred.promise;
      }
      return _healthyReadiness();
    });
    const firstDispatcher = _createFakeDispatcher();
    const firstExt = _createFakeExtension();
    const firstCtx = _createFakeContext({ mode: "rpc" });

    _trackHandle(
      bindSession({
        pi: firstExt.pi,
        owner,
        check,
        createDispatcher: () => {
          return firstDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );

    await firstExt.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      firstCtx.ctx,
    );
    await firstExt.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "turn" }],
        },
      },
      firstCtx.ctx,
    );
    await firstExt.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      firstCtx.ctx,
    );
    await firstExt.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
          },
        },
      },
      firstCtx.ctx,
    );

    const toolMsg = _createAssistantMessage({
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
    });
    const messageEndPromise = firstExt.emit(
      "message_end",
      { type: "message_end", message: toolMsg },
      firstCtx.ctx,
    );
    await Promise.resolve();

    // Supersede first session while complete() renewal is in flight.
    const secondDispatcher = _createFakeDispatcher();
    const secondExt = _createFakeExtension();
    const secondHandle = _trackHandle(
      bindSession({
        pi: secondExt.pi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return secondDispatcher.dispatcher;
        },
        reportError: vi.fn(),
      }),
    );
    completeDeferred.resolve(_healthyReadiness());

    const replaced = await messageEndPromise;
    expect(replaced).toEqual({
      message: {
        ...toolMsg,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()).toBeUndefined();
    await secondHandle.dispose();
  });

  it("distinguishes cancellation from transport failure, preserves existing latches, clears on session_compact_failed, and blocks drifted assistant identity", async () => {
    const owner = createSessionOwner();
    const check = vi.fn(async () => {
      return _healthyReadiness();
    });
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const onOneShotFailure = vi.fn();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    const ext = _createFakeExtension();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check,
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
        onOneShotFailure,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    // Ordinary cancellation preserves aborted message, releases reservation,
    // does not latch, and never marks RPC one-shot failure.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "abort me" }],
        },
      },
      ctxHandle.ctx,
    );
    expect(
      await ext.emit(
        "message_end",
        {
          type: "message_end",
          message: _createAssistantMessage({
            stopReason: "aborted",
            content: [],
            errorMessage: "Request was aborted",
          }),
        },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().isGenerating).toBe(false);
    expect(onOneShotFailure).not.toHaveBeenCalled();

    // Failed compaction clears any pending accounting counts.
    handle.accounting.begin({
      messages: [{ role: "user", content: "before failed compact" }],
    });
    await ext.emit(
      "session_compact_failed",
      {
        type: "session_compact_failed",
        reason: "manual",
        aborted: false,
        willRetry: false,
        fromExtension: false,
      },
      ctxHandle.ctx,
    );
    expect(
      handle.accounting.finish({ input: 10, cacheRead: 0, cacheWrite: 0 }).kind,
    ).toBe("input unverified");

    // Drifted assistant message identity latches even when ctx.model is locked.
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "drift msg" }],
        },
      },
      ctxHandle.ctx,
    );
    const driftedAssistant = _createAssistantMessage({
      provider: "openai",
      model: "gpt-4o",
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: driftedAssistant },
        ctxHandle.ctx,
      ),
    ).toEqual({
      message: {
        ...driftedAssistant,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("model-lock-drift");

    // Subsequent ordinary error/aborted never erases an existing runtime latch.
    const lateError = _createAssistantMessage({
      stopReason: "error",
      content: [],
      errorMessage: "late network error",
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: lateError },
        ctxHandle.ctx,
      ),
    ).toEqual({
      message: {
        ...lateError,
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(owner.getFailure()?.code).toBe("model-lock-drift");
    await handle.dispose();
  });

  it("handles unexpected before_provider_request failures locally by latching and aborting without throwing", async () => {
    const owner = createSessionOwner();
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const ext = _createFakeExtension();
    const ctxHandle = _createFakeContext({ mode: "json" });
    const onOneShotFailure = vi.fn();

    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return fakeDispatcher.dispatcher;
        },
        reportError,
        onOneShotFailure,
      }),
    );

    await ext.emit(
      "session_start",
      { type: "session_start", reason: "startup" },
      ctxHandle.ctx,
    );

    const throwingCtx = {
      ...ctxHandle.ctx,
      get model() {
        throw new Error("corrupt model getter");
      },
    };
    await expect(
      ext.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "hi" }],
          },
        },
        throwingCtx,
      ),
    ).resolves.toBeUndefined();

    expect(owner.getFailure()?.code).toBe("before-provider-request-error");
    expect(ctxHandle.abort).toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    await handle.dispose();
  });

  it.each([
    { label: "pre-check ctx.model throw", failOnModelRead: 1 },
    { label: "post-complete ctx.model throw", failOnModelRead: 2 },
  ])(
    "fails closed at message_end on $label by latching, aborting, and returning blocked replacement",
    async ({ failOnModelRead }) => {
      const owner = createSessionOwner();
      const fakeDispatcher = _createFakeDispatcher();
      const reportError = vi.fn();
      const onOneShotFailure = vi.fn();
      const ext = _createFakeExtension();
      const ctxHandle = _createFakeContext({ mode: "json" });

      const handle = _trackHandle(
        bindSession({
          pi: ext.pi,
          owner,
          check: vi.fn(async () => {
            return _healthyReadiness();
          }),
          createDispatcher: () => {
            return fakeDispatcher.dispatcher;
          },
          reportError,
          onOneShotFailure,
        }),
      );

      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );
      await ext.emit(
        "before_provider_request",
        {
          type: "before_provider_request",
          payload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "throw at message_end" }],
          },
        },
        ctxHandle.ctx,
      );
      await ext.emit(
        "after_provider_response",
        { type: "after_provider_response", status: 200, headers: {} },
        ctxHandle.ctx,
      );
      await ext.emit(
        "provider_stream_event",
        {
          type: "provider_stream_event",
          provider: MAGPIE_MODEL.provider,
          api: MAGPIE_MODEL.api,
          model: MAGPIE_MODEL.id,
          data: {
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 5,
              total_tokens: 105,
            },
          },
        },
        ctxHandle.ctx,
      );

      let modelReads = 0;
      const throwingCtx = {
        ...ctxHandle.ctx,
        get model() {
          modelReads += 1;
          if (modelReads >= failOnModelRead) {
            throw new Error("Extension runner invalidated");
          }
          return ctxHandle.getModel();
        },
      };
      const toolMsg = _createAssistantMessage({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
      });

      const replaced = await ext.emit(
        "message_end",
        { type: "message_end", message: toolMsg },
        throwingCtx,
      );

      expect(replaced).toEqual({
        message: {
          ...toolMsg,
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
        },
      });
      expect(owner.getFailure()?.code).toBe("message-end-verification-error");
      expect(ctxHandle.abort).toHaveBeenCalled();
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      expect(handle.session.getSnapshot().isGenerating).toBe(false);
      await handle.dispose();
    },
  );

  it.each(["reload", "new", "resume", "fork"] as const)(
    "keeps the admission gate closed after healthy session_shutdown(%s) if no replacement binds",
    async (reason) => {
      const { requests } = _installFakeChatFetch();
      const unwrappedFetch = globalThis.fetch;
      const owner = createSessionOwner();
      const reportError = vi.fn();
      const onOneShotFailure = vi.fn();
      const ext = _createFakeExtension();
      const ctxHandle = _createFakeContext({ mode: "json" });
      bindSession({
        pi: ext.pi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return _createFakeDispatcher().dispatcher;
        },
        reportError,
        onOneShotFailure,
      });

      await ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        ctxHandle.ctx,
      );
      await ext.emit(
        "session_shutdown",
        { type: "session_shutdown", reason },
        ctxHandle.ctx,
      );

      expect(globalThis.fetch).not.toBe(unwrappedFetch);
      await expect(
        globalThis.fetch(CHAT_COMPLETIONS_URL, {
          method: "POST",
          body: JSON.stringify({
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "missing replacement" }],
          }),
        }),
      ).rejects.toThrow(/relaunch Magpie|replacement/i);
      expect(requests).toHaveLength(0);
      expect(owner.getFailure()?.code).toBe("session-replacement-failed");
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the admission gate closed after latched session_shutdown(reload) and preserves the original failure", async () => {
    const { requests } = _installFakeChatFetch();
    const owner = createSessionOwner();
    const reportError = vi.fn();
    const ext = _createFakeExtension();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    bindSession({
      pi: ext.pi,
      owner,
      check: vi.fn(async () => {
        return _failedReadiness({ message: "Original resident failure." });
      }),
      createDispatcher: () => {
        return _createFakeDispatcher().dispatcher;
      },
      reportError,
    });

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

    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "post latch failed reload" }],
        }),
      }),
    ).rejects.toThrow("Original resident failure.");
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()?.message).toBe("Original resident failure.");
    expect(reportError).toHaveBeenCalled();
  });

  it("keeps the admission gate closed if replacement throws before transport installation", async () => {
    const { requests } = _installFakeChatFetch();
    const owner = createSessionOwner();
    const reportError = vi.fn();
    const ext = _createFakeExtension();
    const ctxHandle = _createFakeContext({ mode: "rpc" });

    bindSession({
      pi: ext.pi,
      owner,
      check: vi.fn(async () => {
        return _healthyReadiness();
      }),
      createDispatcher: () => {
        return _createFakeDispatcher().dispatcher;
      },
      reportError,
    });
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
      bindSession({
        pi: _createFakeExtension().pi,
        owner,
        createDispatcher: () => {
          throw new Error("dispatcher init failed");
        },
        reportError,
      });
    }).toThrow("dispatcher init failed");

    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "after dispatcher fail" }],
        }),
      }),
    ).rejects.toThrow(/relaunch Magpie|replacement|bind/i);
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it("accepts :latest wire model alias in stream chunks and responseModel", async () => {
    const { owner, ext, ctxHandle, check } = await _createStartedBindHarness();
    const replaced = await _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      chunkModels: [`${MAGPIE_MODEL.id}:latest`, `${MAGPIE_MODEL.id}:latest`],
      messageOverrides: { responseModel: `${MAGPIE_MODEL.id}:latest` },
    });

    expect(replaced).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "complete" }),
    );
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 100/131072 · 22.0 GiB`,
    );
  });

  it.each([
    {
      label: "contradictory chunk.model after valid :latest chunk",
      chunkModels: [`${MAGPIE_MODEL.id}:latest`, "rogue-model-99"],
      responseModel: `${MAGPIE_MODEL.id}:latest`,
    },
    {
      label: "wrong tag in chunk.model",
      chunkModels: [`${MAGPIE_MODEL.id}:dev`],
      responseModel: `${MAGPIE_MODEL.id}:dev`,
    },
    {
      label: "contradictory message.responseModel without chunk.model",
      chunkModels: [undefined],
      responseModel: "rogue-response-model-77",
    },
  ])(
    "blocks $label even with healthy counts and inventory",
    async ({ chunkModels, responseModel }) => {
      const { owner, ext, ctxHandle, check, reportError } =
        await _createStartedBindHarness({ mode: "json" });
      const replaced = await _emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        chunkModels,
        messageOverrides: {
          responseModel,
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "c1", name: "write", arguments: {} },
          ],
        },
      });

      expect(replaced).toMatchObject({
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
        },
      });
      expect(owner.getFailure()?.code).toBe("wire-model-mismatch");
      expect(check).toHaveBeenCalledTimes(1);
      const diagnostic = reportError.mock.calls[0]?.[0] as { message: string };
      expect(diagnostic.message).not.toContain("rogue-");
    },
  );

  it("correlates primary turns via before_provider_headers so post-prep auxiliary calls never overwrite counts", async () => {
    const { requests } = _installFakeChatFetch();
    const { owner, ext, ctxHandle, check } = await _createStartedBindHarness();
    const primaryHeaders: Record<string, string> = {};
    await ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: primaryHeaders },
      ctxHandle.ctx,
    );
    const largePrimary = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "p".repeat(40_000) }],
    };
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: largePrimary },
      ctxHandle.ctx,
    );

    // Auxiliary call starts AFTER primary preparation with a tiny payload.
    const auxResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "tiny aux" }],
      }),
    });
    await auxResp.text();

    // Primary call carries the correlation header (stripped before wire send).
    const primaryResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...primaryHeaders },
      body: JSON.stringify(largePrimary),
    });
    await primaryResp.text();
    expect(requests[1]?.headers["x-magpie-turn-correlation"]).toBeUndefined();

    // Primary message_end with prompt_tokens=10 must still catch truncation.
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        },
      },
      ctxHandle.ctx,
    );
    const replaced = await ext.emit(
      "message_end",
      {
        type: "message_end",
        message: _createAssistantMessage({
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        }),
      },
      ctxHandle.ctx,
    );

    expect(replaced).toMatchObject({
      message: { stopReason: "error", content: [] },
    });
    expect(owner.getFailure()?.code).toBe("possible-input-truncation");
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "request" }),
    );
  });

  it("rejects ambiguous pre-fetch overlap without mutating counts when header correlation is absent", async () => {
    const { requests } = _installFakeChatFetch();
    const { owner, ext, ctxHandle } = await _createStartedBindHarness();
    const largePrimary = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "p".repeat(40_000) }],
    };
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: largePrimary },
      ctxHandle.ctx,
    );

    await expect(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "ambiguous aux" }],
        }),
      }),
    ).rejects.toThrow(/ambiguous|overlap/i);

    expect(requests).toHaveLength(0);
    expect(owner.getFailure()).toBeUndefined();
  });

  it("aborts delayed post-chat renewal via ctx.signal without latching and allows a healthy follow-up prompt", async () => {
    const renewGate = _createDeferred<ReadinessResult>();
    const completeEntered = _createDeferred<void>();
    let completeSignal: AbortSignal | undefined;
    let completeCalls = 0;
    const { owner, ext, ctxHandle, handle, reportError } =
      await _createStartedBindHarness({
        mode: "rpc",
        check: async (request) => {
          if (request.phase === "complete") {
            completeCalls += 1;
            if (completeCalls === 1) {
              completeSignal = request.signal;
              completeEntered.resolve();
              return await renewGate.promise;
            }
          }
          return _healthyReadiness();
        },
      });

    const runAbort = new AbortController();
    ctxHandle.setSignal(runAbort.signal);
    const turnPromise = _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 250,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
      },
    });
    await completeEntered.promise;
    expect(completeSignal?.aborted).toBe(false);

    runAbort.abort(new Error("user cancelled during renewal"));
    const abortedResult = await turnPromise;
    expect(completeSignal?.aborted).toBe(true);
    expect(abortedResult).toMatchObject({
      message: { role: "assistant", content: [], stopReason: "aborted" },
    });
    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    expect(handle.session.getSnapshot().isGenerating).toBe(false);
    expect(handle.session.getSnapshot().lastVerifiedInput).toBeUndefined();

    renewGate.reject(new Error("aborted renewal"));
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      ctxHandle.ctx,
    );

    // Follow-up healthy prompt completes cleanly and updates verified input.
    ctxHandle.setSignal(new AbortController().signal);
    const healthyResult = await _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 120,
    });
    expect(healthyResult).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(120);
  });

  it.each(["json", "print"] as const)(
    "reports incomplete output on stderr and sets nonzero exit on terminal length stop in %s mode",
    async (mode) => {
      const { owner, ext, ctxHandle, handle, reportError, onOneShotFailure } =
        await _createStartedBindHarness({ mode });

      const accepted = await _emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        messageOverrides: { stopReason: "length" },
      });
      expect(accepted).toBeUndefined();
      expect(owner.getFailure()).toBeUndefined();
      expect(handle.session.getSnapshot().lastVerifiedInput).toBe(100);
      expect(onOneShotFailure).not.toHaveBeenCalled();

      await ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: false },
        ctxHandle.ctx,
      );
      expect(owner.getFailure()).toBeUndefined();
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "magpie",
          message: expect.stringMatching(/output token limit|incomplete/i),
        }),
      );
    },
  );

  it("preserves recovery when a later turn completes cleanly after an earlier length stop", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await _createStartedBindHarness({ mode: "json" });

    expect(
      await _emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        messageOverrides: { stopReason: "length" },
      }),
    ).toBeUndefined();
    expect(
      await _emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 110,
        messageOverrides: { stopReason: "stop" },
      }),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );

    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    expect(onOneShotFailure).not.toHaveBeenCalled();
  });

  it("keeps rpc sessions unlatched without one-shot exit on terminal length stop", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await _createStartedBindHarness({ mode: "rpc" });

    expect(
      await _emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        messageOverrides: { stopReason: "length" },
      }),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );

    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
    expect(onOneShotFailure).not.toHaveBeenCalled();
  });

  it("keeps primary raw usage intact when an overlapping auxiliary call runs mid-stream and aligns transformed correlated payloads", async () => {
    const { requests } = _installFakeChatFetch();
    const { owner, ext, ctxHandle, handle } = await _createStartedBindHarness();
    const headers: Record<string, string> = {};
    await ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      ctxHandle.ctx,
    );
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "short" }],
        },
      },
      ctxHandle.ctx,
    );

    // Transformed primary payload with matching token aligns physical estimate.
    const transformed = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "t".repeat(40_000) }],
    };
    const primaryResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(transformed),
    });
    await primaryResp.text();
    expect(requests[0]?.headers["x-magpie-turn-correlation"]).toBeUndefined();

    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: {
          choices: [],
          usage: { prompt_tokens: 10_010, completion_tokens: 4 },
        },
      },
      ctxHandle.ctx,
    );

    // Mid-stream auxiliary call must NOT clear primary raw usage or estimate.
    const auxResp = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "mid-stream aux" }],
      }),
    });
    await auxResp.text();

    const accepted = await ext.emit(
      "message_end",
      {
        type: "message_end",
        message: _createAssistantMessage({
          usage: {
            input: 10_010,
            output: 4,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 10_014,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        }),
      },
      ctxHandle.ctx,
    );
    expect(accepted).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(10_010);
  });
});
