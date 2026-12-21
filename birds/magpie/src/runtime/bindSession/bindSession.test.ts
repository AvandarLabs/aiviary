import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Output } from "@avandar/aiviary-core";
import {
  AgentSessionRuntime,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import magpieModelLock from "../../../extensions/magpieModelLock.ts";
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
import type {
  BoundExtensionHandle,
  ReportRuntimeError,
} from "./bindSession.ts";
import {
  SESSION_IDLE_HEARTBEAT_MS,
  createSessionOwner,
} from "../session/session.ts";
import type { SessionCheckRequest, SessionOwner } from "../session/session.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../session/buildStatus.ts";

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
    needsRenewal: false,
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

type StartedBindHarness = {
  owner: SessionOwner;
  ext: FakeExtensionHarness;
  ctxHandle: FakeContextHandle;
  handle: BoundExtensionHandle;
  requests: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
  }>;
  check: ReturnType<
    typeof vi.fn<
      (request: Readonly<SessionCheckRequest>) => Promise<ReadinessResult>
    >
  >;
  reportError: ReturnType<typeof vi.fn<ReportRuntimeError>>;
  onOneShotFailure: ReturnType<typeof vi.fn<() => void>>;
};

type StartedSessionCore = Omit<StartedBindHarness, "requests">;

async function _startBoundSession(
  options: Readonly<StartedHarnessOptions> = {},
): Promise<StartedSessionCore> {
  const owner = createSessionOwner();
  const check = vi.fn(
    options.check ??
      (async () => {
        return _healthyReadiness();
      }),
  );
  const reportError = vi.fn<ReportRuntimeError>();
  const onOneShotFailure = vi.fn<() => void>();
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

async function _createStartedBindHarness(
  options: Readonly<StartedHarnessOptions> = {},
): Promise<StartedBindHarness> {
  const { requests } = _installFakeChatFetch();
  const core = await _startBoundSession(options);
  return { ...core, requests };
}

async function _expectTerminalBlockResponse(
  responsePromise: Promise<Response>,
  pattern?: RegExp | string,
): Promise<string> {
  const response = await responsePromise;
  expect(response.ok).toBe(false);
  expect(response.status).toBe(403);
  expect(response.headers.get("x-should-retry")).toBe("false");
  const body = (await response.json()) as {
    error?: { message?: string; type?: string };
  };
  expect(body.error?.type).toBe("magpie_runtime_blocked");
  const message = body.error?.message ?? "";
  if (pattern instanceof RegExp) {
    expect(message).toMatch(pattern);
  } else if (typeof pattern === "string") {
    expect(message).toContain(pattern);
  }
  return message;
}

function _postSimpleChat(content: string): Promise<Response> {
  return globalThis.fetch(CHAT_COMPLETIONS_URL, {
    method: "POST",
    body: JSON.stringify({
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content }],
    }),
  });
}

function _buildExact10kPayload(prefix = ""): {
  model: string;
  messages: Array<{ role: "user"; content: string }>;
} {
  const basePayload = { messages: [{ role: "user", content: "" }] };
  const baseLength = Array.from(JSON.stringify(basePayload)).length;
  return {
    model: MAGPIE_MODEL.id,
    messages: [
      {
        role: "user",
        content: `${prefix}${"a".repeat(40_000 - baseLength - prefix.length)}`,
      },
    ],
  };
}

async function _drivePhysicalPrimaryFetch(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    payload: Readonly<Record<string, unknown>>;
    outgoingPayload?: Readonly<Record<string, unknown>>;
    stripHeader?: boolean;
  }>,
): Promise<void> {
  const headers: Record<string, string> = {};
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers },
    options.ctx,
  );
  if (options.stripHeader === true) {
    delete headers["x-magpie-turn-correlation"];
  }
  await options.ext.emit(
    "before_provider_request",
    { type: "before_provider_request", payload: options.payload },
    options.ctx,
  );
  const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(options.outgoingPayload ?? options.payload),
  });
  await response.text();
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

type EmitVerifiedTurnOptions = {
  ext: Readonly<FakeExtensionHarness>;
  ctx: Record<string, unknown>;
  content?: string;
  payload?: Readonly<Record<string, unknown>>;
  outgoingPayload?: Readonly<Record<string, unknown>>;
  stripHeader?: boolean;
  promptTokens?: number;
  chunkModels?: ReadonlyArray<string | undefined>;
  messageOverrides?: Readonly<Record<string, unknown>>;
};

async function _emitVerifiedTurn(
  options: Readonly<EmitVerifiedTurnOptions>,
): Promise<unknown> {
  const promptTokens = options.promptTokens ?? 100;
  const payload = options.payload ?? {
    model: MAGPIE_MODEL.id,
    messages: [{ role: "user", content: options.content ?? "turn" }],
  };
  await _drivePhysicalPrimaryFetch({
    ext: options.ext,
    ctx: options.ctx,
    payload,
    outgoingPayload: options.outgoingPayload,
    stripHeader: options.stripHeader,
  });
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
  const overridesUsage = options.messageOverrides?.["usage"] as
    | Record<string, unknown>
    | undefined;
  const usage = overridesUsage ?? {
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
  async function _assertPreStartGating(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctxHandle: Readonly<FakeContextHandle>;
      requests: readonly unknown[];
    }>,
  ): Promise<void> {
    const { ext, ctxHandle, requests } = options;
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
    await _expectTerminalBlockResponse(_postSimpleChat("early"));
    expect(requests).toHaveLength(0);
  }

  async function _assertStartTransitionsAndReady(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctxHandle: Readonly<FakeContextHandle>;
      check: ReturnType<typeof vi.fn>;
      reportError: ReturnType<typeof vi.fn>;
      startDeferred: Readonly<Deferred<ReadinessResult>>;
    }>,
  ): Promise<void> {
    const { ext, ctxHandle, startDeferred } = options;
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
    startDeferred.resolve(_healthyReadiness());
    await startPromise;
    expect(options.check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "start" }),
    );
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · ?/131072 · 22.0 GiB`,
    );
    expect(options.reportError).not.toHaveBeenCalled();
  }

  it("gates input, agent, tools, and chat until session_start restores and verifies the resident", async () => {
    const { requests } = _installFakeChatFetch();
    const startDeferred = _createDeferred<ReadinessResult>();
    const check = vi.fn(async (request: Readonly<SessionCheckRequest>) => {
      return request.phase === "start"
        ? await startDeferred.promise
        : _healthyReadiness();
    });
    const reportError = vi.fn();
    const ext = _createFakeExtension();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    _trackHandle(
      bindSession({
        pi: ext.pi,
        owner: createSessionOwner(),
        check,
        createDispatcher: () => {
          return _createFakeDispatcher().dispatcher;
        },
        reportError,
      }),
    );

    await _assertPreStartGating({ ext, ctxHandle, requests });
    await _assertStartTransitionsAndReady({
      ext,
      ctxHandle,
      check,
      reportError,
      startDeferred,
    });
    expect(
      await ext.emit(
        "input",
        { type: "input", text: "hello", source: "rpc" },
        ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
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

  it("ignores non-assistant message_end and completes verified assistant turns", async () => {
    const phases: string[] = [];
    const { ext, ctxHandle } = await _createStartedBindHarness({
      mode: "json",
      check: async (request) => {
        phases.push(request.phase);
        return _healthyReadiness();
      },
    });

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

    expect(
      await _emitVerifiedTurn({
        ext,
        ctx: ctxHandle.ctx,
        content: "turn 1",
        chunkModels: [undefined, undefined],
      }),
    ).toBeUndefined();
    expect(phases).toEqual(["start", "request", "complete"]);
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 100/131072 · 22.0 GiB`,
    );
  });

  it("releases ordinary error message_end without latching", async () => {
    const { owner, ext, ctxHandle } = await _createStartedBindHarness({
      mode: "json",
    });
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
  });

  it("replaces verified tool-calling assistant turns when post-chat check fails", async () => {
    const { ext, ctxHandle, reportError, onOneShotFailure } =
      await _createStartedBindHarness({
        mode: "json",
        check: async (request) => {
          return request.phase === "complete"
            ? _failedReadiness({ message: "Resident evicted after response." })
            : _healthyReadiness();
        },
      });
    const replaced = await _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      content: "turn 3",
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }],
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

  async function _bindAndStartForOwner(
    options: Readonly<{
      owner: SessionOwner;
      reason: "startup" | "reload";
      check: (
        request: Readonly<SessionCheckRequest>,
      ) => Promise<ReadinessResult>;
    }>,
  ) {
    const ext = _createFakeExtension();
    const ctxHandle = _createFakeContext({ mode: "rpc" });
    const handle = _trackHandle(
      bindSession({
        pi: ext.pi,
        owner: options.owner,
        check: options.check,
        createDispatcher: () => {
          return _createFakeDispatcher().dispatcher;
        },
        reportError: vi.fn(),
      }),
    );
    await ext.emit(
      "session_start",
      { type: "session_start", reason: options.reason },
      ctxHandle.ctx,
    );
    return { ext, ctxHandle, handle };
  }

  async function _runLatchedReloadCycle(owner: SessionOwner) {
    const first = await _bindAndStartForOwner({
      owner,
      reason: "startup",
      check: vi.fn(async () => {
        return _failedReadiness();
      }),
    });
    await first.ext.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "reload" },
      first.ctxHandle.ctx,
    );
    const secondCheck = vi.fn(async () => {
      return _healthyReadiness();
    });
    const second = await _bindAndStartForOwner({
      owner,
      reason: "reload",
      check: secondCheck,
    });
    return {
      secondCheck,
      secondExt: second.ext,
      secondCtx: second.ctxHandle,
      secondHandle: second.handle,
    };
  }

  it("blocks provider chat traffic across a fresh replacement instance after a latched failure", async () => {
    const { requests } = _installFakeChatFetch();
    const { secondCheck, secondExt, secondCtx, secondHandle } =
      await _runLatchedReloadCycle(createSessionOwner());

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
    await _expectTerminalBlockResponse(_postSimpleChat("after reload"));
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

  function _createFailingRegistrationPi(unsubscribed: string[]): ExtensionAPI {
    let count = 0;
    return {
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
  }

  it("rolls back ownership, handlers, and dispatcher while keeping the admission gate closed if bindSession setup throws", async () => {
    const { requests } = _installFakeChatFetch();
    const unwrappedFetch = globalThis.fetch;
    const owner = createSessionOwner();
    const fakeDispatcher = _createFakeDispatcher();
    const reportError = vi.fn();
    const unsubscribed: string[] = [];
    const failingPi = _createFailingRegistrationPi(unsubscribed);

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
    await _expectTerminalBlockResponse(
      _postSimpleChat("after failed bind"),
      /relaunch Magpie|replacement|bind/i,
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()).toBeDefined();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  async function _emitForeignStreamEvents(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
    }>,
  ): Promise<void> {
    const foreigns = [
      { provider: "openai", api: MAGPIE_MODEL.api, model: MAGPIE_MODEL.id },
      {
        provider: MAGPIE_MODEL.provider,
        api: "anthropic-messages",
        model: MAGPIE_MODEL.id,
      },
      {
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: "other-model",
      },
    ];
    await foreigns.reduce(async (chain, bad) => {
      await chain;
      await options.ext.emit(
        "provider_stream_event",
        {
          type: "provider_stream_event",
          ...bad,
          data: { usage: { prompt_tokens: 1 } },
        },
        options.ctx,
      );
    }, Promise.resolve());
  }

  function _buildUsageCounts(
    options: Readonly<{
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
    }>,
  ): Record<string, unknown> {
    const cacheRead = options.cacheRead ?? 0;
    const cacheWrite = options.cacheWrite ?? 0;
    return {
      input: options.input,
      output: options.output,
      cacheRead,
      cacheWrite,
      totalTokens: options.input + options.output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  }

  async function _finishResponseAndMessageEnd(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
      promptTokens: number;
      chunkModels?: ReadonlyArray<string | undefined>;
      messageOverrides?: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<unknown> {
    await options.ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      options.ctx,
    );
    await _emitStreamChunks({
      ext: options.ext,
      ctx: options.ctx,
      promptTokens: options.promptTokens,
      chunkModels: options.chunkModels ?? [undefined],
    });
    return await options.ext.emit(
      "message_end",
      {
        type: "message_end",
        message: _createAssistantMessage(options.messageOverrides),
      },
      options.ctx,
    );
  }

  async function _prepareTaggedPrimary(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
      payload: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<Record<string, string>> {
    const primaryHeaders: Record<string, string> = {};
    await options.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: primaryHeaders },
      options.ctx,
    );
    await options.ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: options.payload },
      options.ctx,
    );
    return primaryHeaders;
  }

  async function _emitStaleAttemptUsage(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
    }>,
  ): Promise<void> {
    await options.ext.emit(
      "provider_stream_event",
      {
        type: "provider_stream_event",
        provider: MAGPIE_MODEL.provider,
        api: MAGPIE_MODEL.api,
        model: MAGPIE_MODEL.id,
        data: { usage: { prompt_tokens: "stale-bad-attempt" } },
      },
      options.ctx,
    );
    await options.ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      options.ctx,
    );
  }

  it("resets stale raw usage on after_provider_response, filters foreign stream events, and accepts cache split at 7001", async () => {
    const { owner, ext, ctxHandle } = await _createStartedBindHarness({
      mode: "json",
    });
    await _drivePhysicalPrimaryFetch({
      ext,
      ctx: ctxHandle.ctx,
      payload: _buildExact10kPayload(),
    });
    await _emitStaleAttemptUsage({ ext, ctx: ctxHandle.ctx });
    await _emitForeignStreamEvents({ ext, ctx: ctxHandle.ctx });
    await _emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 7001,
      chunkModels: [undefined, undefined],
    });
    const usage = _buildUsageCounts({
      input: 5001,
      output: 4,
      cacheRead: 1500,
      cacheWrite: 500,
    });
    const result = await ext.emit(
      "message_end",
      {
        type: "message_end",
        message: _createAssistantMessage({ stopReason: "length", usage }),
      },
      ctxHandle.ctx,
    );
    expect(result).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 7001/131072 · 22.0 GiB`,
    );
  });

  it("accepts a fully cached turn (input=0, cacheRead=10000) and updates footer", async () => {
    const { owner, ext, ctxHandle } = await _createStartedBindHarness({
      mode: "json",
    });
    const usage = _buildUsageCounts({ input: 0, output: 2, cacheRead: 10_000 });
    const accepted = await _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: _buildExact10kPayload(),
      promptTokens: 10_000,
      messageOverrides: { usage },
    });
    expect(accepted).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(ctxHandle.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      `ready · ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} · 10000/131072 · 22.0 GiB`,
    );
  });

  it("blocks possible input truncation at exact shortfall boundary without echoing prompt text", async () => {
    const { owner, ext, ctxHandle, check, reportError, onOneShotFailure } =
      await _createStartedBindHarness({ mode: "json" });
    const secret = "PRIVATE_UNIT_PROMPT_SENTINEL_777";
    const usage = _buildUsageCounts({
      input: 5000,
      output: 5,
      cacheRead: 1500,
      cacheWrite: 500,
    });
    const replaced = await _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: _buildExact10kPayload(secret),
      promptTokens: 7000,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "w1", name: "write", arguments: {} }],
        usage,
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
    expect(owner.getFailure()?.code).toBe("possible-input-truncation");
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    const reported = reportError.mock.calls[0]?.[0] as {
      message: string;
      fix: string;
    };
    expect(reported.message).toContain("possible input truncation");
    expect(reported.message).toContain("3000");
    expect(reported.message).not.toContain(secret);
    expect(reported.fix).toContain("shorter fresh session");
    expect(
      check.mock.calls.some(([r]) => {
        return r.phase === "complete";
      }),
    ).toBe(false);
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

  async function _emitOrdinaryTransportErrorTurn(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
      content: string;
      errorMessage: string;
    }>,
  ): Promise<unknown> {
    await options.ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: options.content }],
        },
      },
      options.ctx,
    );
    const errMsg = _createAssistantMessage({
      stopReason: "error",
      content: [],
      errorMessage: options.errorMessage,
    });
    return await options.ext.emit(
      "message_end",
      { type: "message_end", message: errMsg },
      options.ctx,
    );
  }

  it("clears ordinary transport errors on verified recovery and clears accounting on compaction", async () => {
    const { owner, ext, ctxHandle, handle, reportError, onOneShotFailure } =
      await _createStartedBindHarness({ mode: "json" });
    expect(
      await _emitOrdinaryTransportErrorTurn({
        ext,
        ctx: ctxHandle.ctx,
        content: "retry me",
        errorMessage: "Connection error.",
      }),
    ).toBeUndefined();
    expect(
      await _emitVerifiedTurn({ ext, ctx: ctxHandle.ctx, content: "retry me" }),
    ).toBeUndefined();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );
    expect(owner.getFailure()).toBeUndefined();
    expect(onOneShotFailure).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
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
  });

  it("marks unrecovered one-shot transport error nonzero at agent_settled without latching", async () => {
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await _createStartedBindHarness({ mode: "json" });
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
    const errMsg = _createAssistantMessage({
      stopReason: "error",
      content: [],
      errorMessage: "socket hang up",
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: errMsg },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(onOneShotFailure).not.toHaveBeenCalled();
    await ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctxHandle.ctx,
    );
    expect(onOneShotFailure).toHaveBeenCalledTimes(1);
    expect(owner.getFailure()).toBeUndefined();
    expect(reportError).not.toHaveBeenCalled();
  });

  function _bindMinimalReplacement(owner: SessionOwner): BoundExtensionHandle {
    return _trackHandle(
      bindSession({
        pi: _createFakeExtension().pi,
        owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return _createFakeDispatcher().dispatcher;
        },
        reportError: vi.fn(),
      }),
    );
  }

  it("checks ownership again after session.complete() renewal before accepting a verified response", async () => {
    const completeDeferred = _createDeferred<ReadinessResult>();
    const completeEntered = _createDeferred<void>();
    const {
      owner,
      ext: firstExt,
      ctxHandle: firstCtx,
    } = await _createStartedBindHarness({
      mode: "rpc",
      check: async (request) => {
        if (request.phase === "complete") {
          completeEntered.resolve();
          return await completeDeferred.promise;
        }
        return _healthyReadiness();
      },
    });
    const messageEndPromise = _emitVerifiedTurn({
      ext: firstExt,
      ctx: firstCtx.ctx,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
      },
    });
    await completeEntered.promise;
    const secondHandle = _bindMinimalReplacement(owner);
    completeDeferred.resolve(_healthyReadiness());
    expect(await messageEndPromise).toMatchObject({
      message: {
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
    const { owner, ext, ctxHandle, reportError, onOneShotFailure } =
      await _createStartedBindHarness({ mode: "json" });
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
  });

  it.each([
    { label: "pre-check ctx.model throw", failOnModelRead: 1 },
    { label: "post-complete ctx.model throw", failOnModelRead: 2 },
  ])(
    "fails closed at message_end on $label by latching, aborting, and returning blocked replacement",
    async ({ failOnModelRead }) => {
      const { owner, ext, ctxHandle, handle, reportError, onOneShotFailure } =
        await _createStartedBindHarness({ mode: "json" });
      await _drivePhysicalPrimaryFetch({
        ext,
        ctx: ctxHandle.ctx,
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "throw at message_end" }],
        },
      });
      await ext.emit(
        "after_provider_response",
        { type: "after_provider_response", status: 200, headers: {} },
        ctxHandle.ctx,
      );
      await _emitStreamChunks({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
        chunkModels: [undefined],
      });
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
      expect(replaced).toMatchObject({
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
        },
      });
      expect(owner.getFailure()?.code).toBe("message-end-verification-error");
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(onOneShotFailure).toHaveBeenCalledTimes(1);
      expect(handle.session.getSnapshot().isGenerating).toBe(false);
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
      await _expectTerminalBlockResponse(
        _postSimpleChat("missing replacement"),
        /relaunch Magpie|replacement/i,
      );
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

    await _expectTerminalBlockResponse(
      _postSimpleChat("post latch failed reload"),
      "Original resident failure.",
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()?.message).toBe("Original resident failure.");
    expect(reportError).toHaveBeenCalled();
  });

  it("keeps the admission gate closed if replacement throws before transport installation", async () => {
    const { owner, ext, ctxHandle, requests, reportError } =
      await _createStartedBindHarness({ mode: "rpc" });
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

    await _expectTerminalBlockResponse(
      _postSimpleChat("after dispatcher fail"),
      /relaunch Magpie|replacement|bind/i,
    );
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
      expect(
        check.mock.calls.map(([request]) => {
          return request.phase;
        }),
      ).toEqual(["start", "request"]);
      const diagnostic = reportError.mock.calls[0]?.[0] as { message: string };
      expect(diagnostic.message).not.toContain("rogue-");
    },
  );

  async function _sendAuxChat(content: string): Promise<void> {
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content }],
      }),
    });
    await response.text();
  }

  async function _postChatPayload(
    options: Readonly<{
      payload: Readonly<Record<string, unknown>>;
      headers?: Readonly<Record<string, string>>;
    }>,
  ): Promise<void> {
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(options.payload),
    });
    await response.text();
  }

  it("correlates primary turns via before_provider_headers so post-prep auxiliary calls never overwrite counts", async () => {
    const { owner, ext, ctxHandle, requests, check } =
      await _createStartedBindHarness();
    const largePrimary = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "p".repeat(40_000) }],
    };
    const primaryHeaders = await _prepareTaggedPrimary({
      ext,
      ctx: ctxHandle.ctx,
      payload: largePrimary,
    });
    await _sendAuxChat("tiny aux");
    await _postChatPayload({ payload: largePrimary, headers: primaryHeaders });
    expect(requests[1]?.headers["x-magpie-turn-correlation"]).toBeUndefined();
    const replaced = await _finishResponseAndMessageEnd({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 10,
      messageOverrides: { usage: _buildUsageCounts({ input: 10, output: 2 }) },
    });
    expect(replaced).toMatchObject({
      message: { stopReason: "error", content: [] },
    });
    expect(owner.getFailure()?.code).toBe("possible-input-truncation");
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "request" }),
    );
  });

  it("rejects ambiguous pre-fetch overlap without mutating counts when header correlation is absent", async () => {
    const { owner, ext, ctxHandle, requests } =
      await _createStartedBindHarness();
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "p".repeat(40_000) }],
        },
      },
      ctxHandle.ctx,
    );
    await _expectTerminalBlockResponse(
      globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "ambiguous aux" }],
        }),
      }),
      /ambiguous|overlap/i,
    );
    expect(requests).toHaveLength(0);
    expect(owner.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(ctxHandle.abort).toHaveBeenCalled();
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

  it("aligns transformed correlated payloads while keeping mid-stream auxiliary calls isolated", async () => {
    const { owner, ext, ctxHandle, handle, requests } =
      await _createStartedBindHarness();
    await _drivePhysicalPrimaryFetch({
      ext,
      ctx: ctxHandle.ctx,
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "short" }],
      },
      outgoingPayload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "t".repeat(40_000) }],
      },
    });
    expect(requests[0]?.headers["x-magpie-turn-correlation"]).toBeUndefined();
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await _emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 10_010,
      chunkModels: [undefined],
    });
    await _sendAuxChat("mid-stream aux");
    const msg = _createAssistantMessage({
      usage: _buildUsageCounts({ input: 10_010, output: 4 }),
    });
    expect(
      await ext.emit(
        "message_end",
        { type: "message_end", message: msg },
        ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(10_010);
  });

  it("blocks assistant acceptance as input unverified when headers are filtered and payload is transformed", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await _createStartedBindHarness({ mode: "json" });
    const blocked = await _emitVerifiedTurn({
      ext,
      ctx: ctxHandle.ctx,
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "short" }],
      },
      outgoingPayload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "x".repeat(40_000) }],
      },
      stripHeader: true,
      promptTokens: 20,
      messageOverrides: {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "write", arguments: {} }],
      },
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
    expect(
      await ext.emit("tool_call", { type: "tool_call" }, ctxHandle.ctx),
    ).toMatchObject({ block: true });
  });

  it("blocks header-filtered primary turns as input unverified even when outgoing payload matches prepared hash", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await _createStartedBindHarness({ mode: "json" });
    const blocked = await _emitVerifiedTurn({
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

  it("never credits a headerless identical-payload auxiliary response to the primary turn", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await _createStartedBindHarness({ mode: "json" });
    const sharedPayload = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "identical messages" }],
    };
    await ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: {} },
      ctxHandle.ctx,
    );
    await ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: sharedPayload },
      ctxHandle.ctx,
    );
    await _sendAuxChat("identical messages");
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await _emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 100,
      chunkModels: [undefined],
    });
    const blocked = await ext.emit(
      "message_end",
      { type: "message_end", message: _createAssistantMessage() },
      ctxHandle.ctx,
    );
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

  async function _sendTaggedSummary(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
      content: string;
    }>,
  ): Promise<void> {
    const summaryHeaders: Record<string, string> = {};
    await options.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: summaryHeaders },
      options.ctx,
    );
    const response = await globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...summaryHeaders },
      body: JSON.stringify({
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: options.content }],
      }),
    });
    await response.text();
  }

  it("allows an overlapping compaction summary issued via before_provider_headers during a tagged primary turn", async () => {
    const { owner, ext, ctxHandle, handle, requests } =
      await _createStartedBindHarness();
    const largePrimary = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "p".repeat(40_000) }],
    };
    const primaryHeaders = await _prepareTaggedPrimary({
      ext,
      ctx: ctxHandle.ctx,
      payload: largePrimary,
    });
    await _sendTaggedSummary({
      ext,
      ctx: ctxHandle.ctx,
      content: "compaction before primary fetch",
    });
    await _postChatPayload({ payload: largePrimary, headers: primaryHeaders });
    await _sendTaggedSummary({
      ext,
      ctx: ctxHandle.ctx,
      content: "compaction during active primary",
    });
    expect(requests).toHaveLength(3);
    requests.forEach((request) => {
      expect(request.headers["x-magpie-turn-correlation"]).toBeUndefined();
    });
    const result = await _finishResponseAndMessageEnd({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 10_010,
      messageOverrides: {
        usage: _buildUsageCounts({ input: 10_010, output: 4 }),
      },
    });
    expect(result).toBeUndefined();
    expect(owner.getFailure()).toBeUndefined();
    expect(handle.session.getSnapshot().lastVerifiedInput).toBe(10_010);
  });

  it("blocks assistant message_end as input unverified when no physical primary response ran", async () => {
    const { owner, ext, ctxHandle, reportError } =
      await _createStartedBindHarness({ mode: "json" });
    await ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "no fetch" }],
        },
      },
      ctxHandle.ctx,
    );
    await ext.emit(
      "after_provider_response",
      { type: "after_provider_response", status: 200, headers: {} },
      ctxHandle.ctx,
    );
    await _emitStreamChunks({
      ext,
      ctx: ctxHandle.ctx,
      promptTokens: 100,
      chunkModels: [undefined],
    });
    const blocked = await ext.emit(
      "message_end",
      { type: "message_end", message: _createAssistantMessage() },
      ctxHandle.ctx,
    );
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
      await _createStartedBindHarness();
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

    const quitHarness = await _createStartedBindHarness();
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
    const cleanup = await _createStartedBindHarness();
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

  it("rejects pinned AgentSessionRuntime.importFromJsonl before copying foreign files after detached reload", async () => {
    const { root, sessionDir, foreignFile, manager } =
      await _seedRealImportWorkspace();
    try {
      const { owner, ext, ctxHandle, reportError } =
        await _createStartedBindHarness();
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

  it("emits the partial-bind failure diagnostic exactly once through magpieModelLock followed by a denied fetch", async () => {
    const { requests } = _installFakeChatFetch();
    const errorSpy = vi.spyOn(Output, "error").mockImplementation(() => {});
    let count = 0;
    const failingPi = {
      on: () => {
        count += 1;
        if (count === 3) {
          throw new Error("entry registration failed");
        }
        return () => {};
      },
      setModel: vi.fn(async () => {
        return true;
      }),
    } as unknown as ExtensionAPI;
    try {
      expect(() => {
        magpieModelLock(failingPi);
      }).toThrow("entry registration failed");
      await _expectTerminalBlockResponse(
        _postSimpleChat("denied after entry failure"),
        /replacement|relaunch Magpie/i,
      );
      expect(requests).toHaveLength(0);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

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
      await _postChatPayload({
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
        await _createStartedBindHarness();
      await _runStandaloneSummary({ ext, ctx: ctxHandle.ctx, mode, emitTree });
      expect(
        await ext.emit(
          "input",
          { type: "input", text: "next prompt" },
          ctxHandle.ctx,
        ),
      ).toEqual({ action: "continue" });
      await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
      const accepted = await _emitVerifiedTurn({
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
    const { owner, ext, ctxHandle, handle } = await _createStartedBindHarness();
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
    const accepted = await _emitVerifiedTurn({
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
      await _createStartedBindHarness({ mode: "json" });
    await _runStandaloneSummary({
      ext,
      ctx: ctxHandle.ctx,
      mode: "filtered",
      emitTree: true,
    });
    await ext.emit("input", { type: "input", text: "next" }, ctxHandle.ctx);
    await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
    const blocked = await _emitVerifiedTurn({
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

  async function _prepareTwoPendingHeaders(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
      preparedPayload: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<{
    primaryHeaders: Record<string, string>;
    summaryHeaders: Record<string, string>;
  }> {
    const primaryHeaders: Record<string, string> = {};
    const summaryHeaders: Record<string, string> = {};
    await options.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: primaryHeaders },
      options.ctx,
    );
    await options.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: summaryHeaders },
      options.ctx,
    );
    await options.ext.emit(
      "before_provider_request",
      { type: "before_provider_request", payload: options.preparedPayload },
      options.ctx,
    );
    return { primaryHeaders, summaryHeaders };
  }

  async function _expectBlockedAmbiguousPair(
    options: Readonly<{
      order: "primary-first" | "summary-first";
      primaryHeaders: Readonly<Record<string, string>>;
      summaryHeaders: Readonly<Record<string, string>>;
      primaryPayload: Readonly<Record<string, unknown>>;
      summaryPayload: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<void> {
    const first =
      options.order === "primary-first"
        ? { payload: options.primaryPayload, headers: options.primaryHeaders }
        : { payload: options.summaryPayload, headers: options.summaryHeaders };
    const second =
      options.order === "primary-first"
        ? { payload: options.summaryPayload, headers: options.summaryHeaders }
        : { payload: options.primaryPayload, headers: options.primaryHeaders };
    const sendPayload = (
      entry: Readonly<{
        payload: Readonly<Record<string, unknown>>;
        headers: Readonly<Record<string, string>>;
      }>,
    ): Promise<Response> => {
      return globalThis.fetch(CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json", ...entry.headers },
        body: JSON.stringify(entry.payload),
      });
    };
    await _expectTerminalBlockResponse(sendPayload(first), /ambiguous/i);
    await _expectTerminalBlockResponse(sendPayload(second), /ambiguous/i);
  }

  function _expectAmbiguousBlockedResult(
    options: Readonly<{
      blocked: unknown;
      owner: Readonly<SessionOwner>;
      reportError: ReturnType<typeof vi.fn>;
    }>,
  ): string {
    expect(options.blocked).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    expect(options.owner.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(options.reportError).toHaveBeenCalledTimes(1);
    const entry = options.reportError.mock.calls[0]?.[0] as
      | { message?: string }
      | undefined;
    return entry?.message ?? "";
  }

  it.each(["primary-first", "summary-first"] as const)(
    "fails closed instead of crediting a summary estimate when two pending headers precede an edited primary (%s)",
    async (order) => {
      const { owner, ext, ctxHandle, requests, reportError } =
        await _createStartedBindHarness({ mode: "json" });
      const { primaryHeaders, summaryHeaders } =
        await _prepareTwoPendingHeaders({
          ext,
          ctx: ctxHandle.ctx,
          preparedPayload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "short primary" }],
          },
        });
      await _expectBlockedAmbiguousPair({
        order,
        primaryHeaders,
        summaryHeaders,
        primaryPayload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "edited primary" }],
        },
        summaryPayload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "s".repeat(12_800) }],
        },
      });
      expect(requests).toHaveLength(0);
      const blocked = await _finishResponseAndMessageEnd({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
      });
      const message = _expectAmbiguousBlockedResult({
        blocked,
        owner,
        reportError,
      });
      expect(message).toMatch(/ambiguous/i);
      expect(message).not.toContain("3211");
    },
  );

  it.each(["summary-first", "primary-first"] as const)(
    "fails closed when two pending headers carry identical payloads (%s)",
    async (order) => {
      const { owner, ext, ctxHandle, requests, reportError } =
        await _createStartedBindHarness({ mode: "json" });
      const sharedPayload = {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "identical messages" }],
      };
      const { primaryHeaders, summaryHeaders } =
        await _prepareTwoPendingHeaders({
          ext,
          ctx: ctxHandle.ctx,
          preparedPayload: sharedPayload,
        });
      await _expectBlockedAmbiguousPair({
        order,
        primaryHeaders,
        summaryHeaders,
        primaryPayload: sharedPayload,
        summaryPayload: sharedPayload,
      });
      expect(requests).toHaveLength(0);
      const blocked = await _finishResponseAndMessageEnd({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
      });
      _expectAmbiguousBlockedResult({ blocked, owner, reportError });
    },
  );

  function _createSseChatResponse(promptTokens: number): Response {
    const chunks = [
      `data: ${JSON.stringify({
        id: "cmpl-sse",
        object: "chat.completion.chunk",
        model: MAGPIE_MODEL.id,
        choices: [
          { index: 0, delta: { content: "OK" }, finish_reason: "stop" },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "cmpl-sse",
        object: "chat.completion.chunk",
        model: MAGPIE_MODEL.id,
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 5,
          total_tokens: promptTokens + 5,
        },
      })}\n\n`,
      "data: [DONE]\n\n",
    ];
    return new Response(chunks.join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  async function _createRealProviderModel(): Promise<{
    modelRuntime: ModelRuntime;
    model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
  }> {
    const modelRuntime = await ModelRuntime.create({
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerProvider(MAGPIE_MODEL.provider, {
      baseUrl: MAGPIE_MODEL.baseUrl,
      apiKey: MAGPIE_MODEL.apiKey,
      api: MAGPIE_MODEL.api,
      models: [
        {
          id: MAGPIE_MODEL.id,
          name: MAGPIE_MODEL.id,
          reasoning: true,
          input: [MAGPIE_MODEL.input],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: MAGPIE_MODEL.contextWindow,
          maxTokens: MAGPIE_MODEL.maxTokens,
          compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
        },
      ],
    });
    const model = modelRuntime.getModel(MAGPIE_MODEL.provider, MAGPIE_MODEL.id);
    if (model === undefined) {
      throw new Error("Expected prescribed Magpie model in ModelRuntime.");
    }
    return { modelRuntime, model };
  }

  type RealProviderHarness = StartedSessionCore & {
    modelRuntime: ModelRuntime;
    model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
    baseFetchCalls: number[];
  };

  function _installRealProviderBaseFetch(
    baseFetch: typeof fetch | undefined,
  ): number[] {
    const baseFetchCalls: number[] = [];
    globalThis.fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      baseFetchCalls.push(baseFetchCalls.length + 1);
      if (baseFetch !== undefined) {
        return await baseFetch(input, init);
      }
      return _createSseChatResponse(100);
    }) as typeof fetch;
    return baseFetchCalls;
  }

  async function _createRealProviderHarness(
    options: Readonly<{ mode?: "rpc" | "json"; baseFetch?: typeof fetch }> = {},
  ): Promise<RealProviderHarness> {
    const baseFetchCalls = _installRealProviderBaseFetch(options.baseFetch);
    const core = await _startBoundSession({ mode: options.mode });
    const providerModel = await _createRealProviderModel();
    return {
      ...core,
      ...providerModel,
      baseFetchCalls,
    };
  }

  type RealProviderAttemptOptions = {
    harness: Readonly<RealProviderHarness>;
    prompt: string;
    headers?: Readonly<Record<string, string>>;
    maxRetries?: number;
    signal?: AbortSignal;
    onStreamChunk?: (data: unknown) => void;
  };

  function _createRealProviderCallbacks(
    harness: Readonly<RealProviderHarness>,
  ) {
    const { ext, ctxHandle } = harness;
    return {
      onPayload: async (payload: unknown) => {
        await ext.emit(
          "before_provider_request",
          { type: "before_provider_request", payload },
          ctxHandle.ctx,
        );
        return undefined;
      },
      onResponse: async (response: {
        status: number;
        headers: Record<string, string>;
      }) => {
        await ext.emit(
          "after_provider_response",
          { type: "after_provider_response", ...response },
          ctxHandle.ctx,
        );
      },
      onProviderStreamEvent: async (
        data: unknown,
        currentModel: { provider: string; api: string; id: string },
      ) => {
        await ext.emit(
          "provider_stream_event",
          {
            type: "provider_stream_event",
            provider: currentModel.provider,
            api: currentModel.api,
            model: currentModel.id,
            data,
          },
          ctxHandle.ctx,
        );
      },
    };
  }

  function _createRealProviderCallbacksWithChunkHook(
    options: Readonly<{
      harness: Readonly<RealProviderHarness>;
      onStreamChunk: (data: unknown) => void;
    }>,
  ) {
    const base = _createRealProviderCallbacks(options.harness);
    return {
      ...base,
      onProviderStreamEvent: async (
        data: unknown,
        currentModel: { provider: string; api: string; id: string },
      ) => {
        await base.onProviderStreamEvent(data, currentModel);
        options.onStreamChunk(data);
      },
    };
  }

  async function _runRealProviderAttempt(
    options: Readonly<RealProviderAttemptOptions>,
  ) {
    const { harness, onStreamChunk } = options;
    const callbacks =
      onStreamChunk === undefined
        ? _createRealProviderCallbacks(harness)
        : _createRealProviderCallbacksWithChunkHook({ harness, onStreamChunk });
    return await harness.modelRuntime.completeSimple(
      harness.model,
      {
        messages: [
          { role: "user", content: options.prompt, timestamp: FIXED_NOW_MS },
        ],
      },
      {
        apiKey: MAGPIE_MODEL.apiKey,
        headers: options.headers ? { ...options.headers } : undefined,
        maxRetries: options.maxRetries ?? 1,
        signal: options.signal,
        ...callbacks,
      },
    );
  }

  function _wrapGuardedFetchCounter(): () => number {
    let guardedAttempts = 0;
    const installedFetch = globalThis.fetch;
    globalThis.fetch = ((input, init) => {
      guardedAttempts += 1;
      return installedFetch(input, init);
    }) as typeof fetch;
    return () => {
      return guardedAttempts;
    };
  }

  async function _expectLatchedProviderOutcome(
    options: Readonly<{
      harness: Readonly<RealProviderHarness>;
      providerMessage: unknown;
    }>,
  ): Promise<void> {
    const { harness, providerMessage } = options;
    const { ctx } = harness.ctxHandle;
    const replacement = await harness.ext.emit(
      "message_end",
      { type: "message_end", message: providerMessage },
      ctx,
    );
    expect(replacement).toMatchObject({
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      },
    });
    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: false },
      ctx,
    );
    expect(harness.owner.getFailure()?.code).toBe("chat-correlation-ambiguous");
    expect(harness.handle.session.isReady()).toBe(false);
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.ctxHandle.abort).toHaveBeenCalled();
    expect(
      await harness.ext.emit("input", { type: "input", text: "next" }, ctx),
    ).toEqual({ action: "handled" });
    expect(
      await harness.ext.emit(
        "tool_call",
        { type: "tool_call", toolName: "write" },
        ctx,
      ),
    ).toMatchObject({ block: true });
  }

  type SignalRetryCase =
    | "with-linked-signal"
    | "without-provider-signal"
    | "context-signal-omitted-by-provider";

  it.each([
    "with-linked-signal",
    "without-provider-signal",
    "context-signal-omitted-by-provider",
  ] as const)(
    "latches ambiguous primary through real pi-ai without retries or backoff (%s)",
    async (signalMode: SignalRetryCase) => {
      const harness = await _createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      if (signalMode !== "without-provider-signal") {
        harness.ctxHandle.setSignal(runAbort.signal);
        harness.ctxHandle.abort.mockImplementation(() => {
          runAbort.abort();
        });
      }
      const primaryHeaders: Record<string, string> = {};
      await harness.ext.emit(
        "before_provider_headers",
        { type: "before_provider_headers", headers: primaryHeaders },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "before_provider_headers",
        { type: "before_provider_headers", headers: {} },
        harness.ctxHandle.ctx,
      );
      const getGuardedAttempts = _wrapGuardedFetchCounter();
      const providerMessage = await _runRealProviderAttempt({
        harness,
        prompt: "ambiguous real provider turn",
        headers: primaryHeaders,
        maxRetries: 3,
        signal:
          signalMode === "with-linked-signal" ? runAbort.signal : undefined,
      });

      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(harness.check).toHaveBeenCalledTimes(1);
      expect(getGuardedAttempts()).toBe(
        signalMode === "with-linked-signal" ? 0 : 1,
      );
      if (signalMode !== "with-linked-signal") {
        expect(providerMessage.stopReason).toBe("error");
        expect(providerMessage.errorMessage).not.toContain("Connection error.");
      }
      await _expectLatchedProviderOutcome({ harness, providerMessage });
    },
  );

  it.each(["with-signal", "without-signal"] as const)(
    "latches ambiguous fetch at transport boundary without retries when headerless overlap reaches real pi-ai (%s)",
    async (signalMode) => {
      const harness = await _createRealProviderHarness({ mode: "json" });
      const runAbort = new AbortController();
      if (signalMode === "with-signal") {
        harness.ctxHandle.setSignal(runAbort.signal);
        harness.ctxHandle.abort.mockImplementation(() => {
          runAbort.abort();
        });
      }
      const getGuardedAttempts = _wrapGuardedFetchCounter();

      const providerMessage = await _runRealProviderAttempt({
        harness,
        prompt: "headerless prepared turn",
        maxRetries: 3,
        signal: signalMode === "with-signal" ? runAbort.signal : undefined,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(harness.onOneShotFailure).toHaveBeenCalled();
      await _expectLatchedProviderOutcome({ harness, providerMessage });
    },
  );

  function _queueMicrotaskAbort(
    options: Readonly<{ controller: AbortController; offset: number }>,
  ): void {
    const step = (remaining: number): void => {
      if (remaining <= 0) {
        options.controller.abort(new Error("caller cancelled before classify"));
        return;
      }
      void Promise.resolve().then(() => {
        step(remaining - 1);
      });
    };
    step(options.offset);
  }

  function _wrapGuardedFetchWithMicrotaskAbort(
    options: Readonly<{ controller: AbortController; offset: number }>,
  ): () => number {
    let guardedAttempts = 0;
    const installedFetch = globalThis.fetch;
    globalThis.fetch = ((input, init) => {
      guardedAttempts += 1;
      if (guardedAttempts === 1) {
        _queueMicrotaskAbort(options);
      }
      return installedFetch(input, init);
    }) as typeof fetch;
    return () => {
      return guardedAttempts;
    };
  }

  it.each([1, 2, 3] as const)(
    "preserves ordinary caller cancellation winning before correlation at microtask offset %i",
    async (offset) => {
      const harness = await _createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      harness.ctxHandle.setSignal(runAbort.signal);
      harness.ctxHandle.abort.mockImplementation(() => {
        runAbort.abort();
      });
      const getGuardedAttempts = _wrapGuardedFetchWithMicrotaskAbort({
        controller: runAbort,
        offset,
      });
      const providerMessage = await _runRealProviderAttempt({
        harness,
        prompt: "headerless turn cancelled before classification",
        maxRetries: 1,
        signal: runAbort.signal,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(providerMessage.stopReason).toBe("aborted");
      expect(
        await harness.ext.emit(
          "message_end",
          { type: "message_end", message: providerMessage },
          harness.ctxHandle.ctx,
        ),
      ).toBeUndefined();
      expect(harness.owner.getFailure()).toBeUndefined();
      expect(
        await harness.ext.emit(
          "input",
          { type: "input", text: "follow up" },
          harness.ctxHandle.ctx,
        ),
      ).toEqual({ action: "continue" });
    },
  );

  it("retains correlation latch when caller abort arrives after ambiguity already latched", async () => {
    const harness = await _createRealProviderHarness({ mode: "rpc" });
    const runAbort = new AbortController();
    harness.ctxHandle.setSignal(runAbort.signal);
    const getGuardedAttempts = _wrapGuardedFetchWithMicrotaskAbort({
      controller: runAbort,
      offset: 6,
    });
    const providerMessage = await _runRealProviderAttempt({
      harness,
      prompt: "headerless turn cancelled after latch",
      maxRetries: 3,
      signal: runAbort.signal,
    });

    expect(getGuardedAttempts()).toBe(1);
    expect(harness.baseFetchCalls).toHaveLength(0);
    await _expectLatchedProviderOutcome({ harness, providerMessage });
  });

  it("keeps ordinary network errors recoverable through real pi-ai retries", async () => {
    let networkCalls = 0;
    const harness = await _createRealProviderHarness({
      mode: "rpc",
      baseFetch: async () => {
        networkCalls += 1;
        if (networkCalls === 1) {
          throw new TypeError("fetch failed");
        }
        return _createSseChatResponse(100);
      },
    });
    const headers: Record<string, string> = {};
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      harness.ctxHandle.ctx,
    );
    const recovered = await _runRealProviderAttempt({
      harness,
      prompt: "transient network retry",
      headers,
      maxRetries: 1,
    });
    expect(recovered.stopReason).toBe("stop");
    expect(
      await harness.ext.emit(
        "message_end",
        { type: "message_end", message: recovered },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(harness.owner.getFailure()).toBeUndefined();
    expect(harness.handle.session.getSnapshot().lastVerifiedInput).toBe(100);
  });

  it("keeps genuine caller cancellation recoverable through real pi-ai", async () => {
    const harness = await _createRealProviderHarness({ mode: "rpc" });
    const headers: Record<string, string> = {};
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      harness.ctxHandle.ctx,
    );
    const callerAbort = new AbortController();
    callerAbort.abort(new Error("user cancelled"));
    const aborted = await _runRealProviderAttempt({
      harness,
      prompt: "cancelled turn",
      headers,
      maxRetries: 1,
      signal: callerAbort.signal,
    });
    expect(aborted.stopReason).toBe("aborted");
    expect(
      await harness.ext.emit(
        "message_end",
        { type: "message_end", message: aborted },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(harness.owner.getFailure()).toBeUndefined();
    expect(
      await harness.ext.emit(
        "input",
        { type: "input", text: "follow up" },
        harness.ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
  });

  async function _finishLivePrimaryAfterPrePrepAux(
    options: Readonly<{
      ext: Readonly<FakeExtensionHarness>;
      ctx: Record<string, unknown>;
      primaryHeaders: Readonly<Record<string, string>>;
      outgoingContent: string;
    }>,
  ): Promise<unknown> {
    await _sendAuxChat("filtered unrelated aux fetch");
    await _sendTaggedSummary({
      ext: options.ext,
      ctx: options.ctx,
      content: "second tagged aux call",
    });
    await options.ext.emit(
      "before_provider_request",
      {
        type: "before_provider_request",
        payload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "live primary" }],
        },
      },
      options.ctx,
    );
    await _postChatPayload({
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: options.outgoingContent }],
      },
      headers: options.primaryHeaders,
    });
    return await _finishResponseAndMessageEnd({
      ext: options.ext,
      ctx: options.ctx,
      promptTokens: 100,
    });
  }

  it.each([
    {
      label: "idle-aux filtered + unchanged",
      withIdleAux: true,
      outgoingContent: "live primary",
    },
    {
      label: "idle-aux filtered + edited",
      withIdleAux: true,
      outgoingContent: "edited live primary",
    },
    {
      label: "raw headerless + unchanged",
      withIdleAux: false,
      outgoingContent: "live primary",
    },
  ])(
    "preserves a live primary header across an unrelated filtered fetch and another tagged auxiliary ($label)",
    async ({ withIdleAux, outgoingContent }) => {
      const { owner, ext, ctxHandle, handle, requests } =
        await _createStartedBindHarness();
      let idle = withIdleAux;
      ctxHandle.ctx["isIdle"] = () => {
        return idle;
      };
      if (withIdleAux) {
        await ext.emit(
          "before_provider_headers",
          { type: "before_provider_headers", headers: {} },
          ctxHandle.ctx,
        );
        idle = false;
      }
      const primaryHeaders: Record<string, string> = {};
      await ext.emit(
        "before_provider_headers",
        { type: "before_provider_headers", headers: primaryHeaders },
        ctxHandle.ctx,
      );
      const accepted = await _finishLivePrimaryAfterPrePrepAux({
        ext,
        ctx: ctxHandle.ctx,
        primaryHeaders,
        outgoingContent,
      });
      expect(accepted).toBeUndefined();
      expect(owner.getFailure()).toBeUndefined();
      expect(requests).toHaveLength(3);
      expect(handle.session.getSnapshot().lastVerifiedInput).toBe(100);
    },
  );

  type ResolvedAssistantOutcome = {
    stopReason?: string;
    content?: readonly unknown[];
    errorMessage?: string;
  };

  async function _emitMessageEndAndResolveFinal(
    options: Readonly<{
      harness: Readonly<RealProviderHarness>;
      providerMessage: Readonly<ResolvedAssistantOutcome>;
      aborted?: boolean;
    }>,
  ): Promise<ResolvedAssistantOutcome> {
    const replacement = (await options.harness.ext.emit(
      "message_end",
      { type: "message_end", message: options.providerMessage },
      options.harness.ctxHandle.ctx,
    )) as { message?: ResolvedAssistantOutcome } | undefined;
    await options.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: options.aborted ?? true },
      options.harness.ctxHandle.ctx,
    );
    return replacement?.message ?? options.providerMessage;
  }

  function _bindReplacementSession(
    harness: Readonly<RealProviderHarness>,
  ): BoundExtensionHandle {
    const nextExt = _createFakeExtension();
    return _trackHandle(
      bindSession({
        pi: nextExt.pi,
        owner: harness.owner,
        check: vi.fn(async () => {
          return _healthyReadiness();
        }),
        createDispatcher: () => {
          return _createFakeDispatcher().dispatcher;
        },
        reportError: harness.reportError,
      }),
    );
  }

  async function _emitDuplicatePendingHeaders(
    harness: Readonly<RealProviderHarness>,
  ): Promise<Record<string, string>> {
    const primaryHeaders: Record<string, string> = {};
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: primaryHeaders },
      harness.ctxHandle.ctx,
    );
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers: {} },
      harness.ctxHandle.ctx,
    );
    return primaryHeaders;
  }

  async function _runCapturedReloadAmbiguity(
    mode: "detached-after-reload" | "rebound-after-reload",
  ) {
    const harness = await _createRealProviderHarness({ mode: "rpc" });
    const primaryHeaders = await _emitDuplicatePendingHeaders(harness);
    const getGuardedAttempts = _wrapGuardedFetchCounter();
    let replacementHandle: BoundExtensionHandle | undefined;
    const callbacks = _createRealProviderCallbacks(harness);
    const providerMessage = await harness.modelRuntime.completeSimple(
      harness.model,
      {
        messages: [
          {
            role: "user",
            content: "captured guard after reload",
            timestamp: FIXED_NOW_MS,
          },
        ],
      },
      {
        apiKey: MAGPIE_MODEL.apiKey,
        headers: { ...primaryHeaders },
        maxRetries: 3,
        ...callbacks,
        onPayload: async (payload: unknown) => {
          await callbacks.onPayload(payload);
          await harness.ext.emit(
            "session_shutdown",
            { type: "session_shutdown", reason: "reload" },
            harness.ctxHandle.ctx,
          );
          if (mode === "rebound-after-reload") {
            replacementHandle = _bindReplacementSession(harness);
          }
          return undefined;
        },
      },
    );
    return { harness, providerMessage, getGuardedAttempts, replacementHandle };
  }

  it.each(["detached-after-reload", "rebound-after-reload"] as const)(
    "returns terminal 403 without retries when a captured OpenAI client enters its pre-reload guard (%s)",
    async (mode) => {
      const {
        harness,
        providerMessage,
        getGuardedAttempts,
        replacementHandle,
      } = await _runCapturedReloadAmbiguity(mode);

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(providerMessage.stopReason).toBe("error");
      expect(providerMessage.errorMessage).not.toContain("Connection error.");
      expect(harness.owner.getFailure()?.code).toBe(
        "chat-correlation-ambiguous",
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);

      if (mode === "detached-after-reload") {
        await _expectTerminalBlockResponse(
          _postSimpleChat("detached gate after reload"),
          /ambiguous/i,
        );
      } else {
        expect(replacementHandle?.session.isCurrent()).toBe(true);
      }
      expect(harness.baseFetchCalls).toHaveLength(0);
    },
  );

  it.each([
    { signalMode: "linked" as const, headerMode: "tagged" as const },
    { signalMode: "linked" as const, headerMode: "headerless" as const },
    { signalMode: "omitted" as const, headerMode: "tagged" as const },
    { signalMode: "omitted" as const, headerMode: "headerless" as const },
  ])(
    "aborts a canceled run cleanly without downstream sends, retries, or latch ($signalMode, $headerMode)",
    async ({ signalMode, headerMode }) => {
      const harness = await _createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      harness.ctxHandle.setSignal(runAbort.signal);
      let headers: Record<string, string> | undefined;
      if (headerMode === "tagged") {
        headers = {};
        await harness.ext.emit(
          "before_provider_headers",
          { type: "before_provider_headers", headers },
          harness.ctxHandle.ctx,
        );
      }
      const getGuardedAttempts = _wrapGuardedFetchWithMicrotaskAbort({
        controller: runAbort,
        offset: 0,
      });
      const providerMessage = await _runRealProviderAttempt({
        harness,
        prompt: "canceled at fetch entry",
        headers,
        maxRetries: 3,
        signal: signalMode === "linked" ? runAbort.signal : undefined,
      });
      const finalAssistant = await _emitMessageEndAndResolveFinal({
        harness,
        providerMessage,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(harness.check).toHaveBeenCalledTimes(1);
      expect(finalAssistant.stopReason).toBe("aborted");
      expect(harness.owner.getFailure()).toBeUndefined();
      expect(
        await harness.ext.emit(
          "input",
          { type: "input", text: "follow up" },
          harness.ctxHandle.ctx,
        ),
      ).toEqual({ action: "continue" });
    },
  );

  it.each(["tagged", "headerless"] as const)(
    "aborts an omitted-signal run canceled during validation without retries or latch (%s)",
    async (headerMode) => {
      const harness = await _createRealProviderHarness({ mode: "rpc" });
      const runAbort = new AbortController();
      harness.ctxHandle.setSignal(runAbort.signal);
      let headers: Record<string, string> | undefined;
      if (headerMode === "tagged") {
        headers = {};
        await harness.ext.emit(
          "before_provider_headers",
          { type: "before_provider_headers", headers },
          harness.ctxHandle.ctx,
        );
      }
      const getGuardedAttempts = _wrapGuardedFetchWithMicrotaskAbort({
        controller: runAbort,
        offset: 2,
      });
      const providerMessage = await _runRealProviderAttempt({
        harness,
        prompt: "canceled mid-validation with omitted signal",
        headers,
        maxRetries: 3,
      });
      const finalAssistant = await _emitMessageEndAndResolveFinal({
        harness,
        providerMessage,
      });

      expect(getGuardedAttempts()).toBe(1);
      expect(harness.baseFetchCalls).toHaveLength(0);
      expect(finalAssistant.stopReason).toBe("aborted");
      expect(harness.owner.getFailure()).toBeUndefined();
      expect(
        await harness.ext.emit(
          "input",
          { type: "input", text: "follow up" },
          harness.ctxHandle.ctx,
        ),
      ).toEqual({ action: "continue" });
    },
  );

  it("preserves independent lifetime of tagged and headerless auxiliary calls when a prepared run is canceled", async () => {
    const { owner, ext, ctxHandle, requests } =
      await _createStartedBindHarness();
    const runAbort = new AbortController();
    ctxHandle.setSignal(runAbort.signal);
    const primaryPayload = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "prepared primary" }],
    };
    await _prepareTaggedPrimary({
      ext,
      ctx: ctxHandle.ctx,
      payload: primaryPayload,
    });
    runAbort.abort(new Error("primary canceled"));

    await _sendTaggedSummary({
      ext,
      ctx: ctxHandle.ctx,
      content: "independent tagged summary",
    });
    const headerlessAux = await _postSimpleChat("independent headerless aux");
    expect(headerlessAux.status).toBe(200);
    await headerlessAux.text();

    expect(requests).toHaveLength(2);
    expect(owner.getFailure()).toBeUndefined();
  });

  type GatedSseOptions = {
    finishChunk: string;
    usageChunk: string | undefined;
    releaseUsage: Promise<void>;
    signal: AbortSignal | undefined;
    onChunkDelivered: () => void;
  };

  type EnqueueGatedSseTailOptions = {
    controller: ReadableStreamDefaultController<Uint8Array>;
    encoder: TextEncoder;
    usageChunk: string | undefined;
    onChunkDelivered: () => void;
    cleanup: () => void;
  };

  type StartGatedSseOptions = {
    streamOptions: Readonly<GatedSseOptions>;
    controller: ReadableStreamDefaultController<Uint8Array>;
    isStreamClosed: () => boolean;
    cleanup: () => void;
    setOnAbort: (handler: () => void) => void;
  };

  function _buildFinishSseChunk(
    options: Readonly<{
      model?: string;
      delta: Readonly<Record<string, unknown>>;
      finishReason: "stop" | "tool_calls";
    }>,
  ): string {
    return `data: ${JSON.stringify({
      id: "cmpl-gated",
      object: "chat.completion.chunk",
      model: options.model ?? MAGPIE_MODEL.id,
      choices: [
        {
          index: 0,
          delta: options.delta,
          finish_reason: options.finishReason,
        },
      ],
    })}\n\n`;
  }

  function _buildUsageSseChunk(promptTokens: number): string {
    return `data: ${JSON.stringify({
      id: "cmpl-gated",
      object: "chat.completion.chunk",
      model: MAGPIE_MODEL.id,
      choices: [],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: 5,
        total_tokens: promptTokens + 5,
      },
    })}\n\n`;
  }

  function _enqueueGatedSseTail(
    options: Readonly<EnqueueGatedSseTailOptions>,
  ): void {
    if (options.usageChunk !== undefined) {
      options.onChunkDelivered();
      options.controller.enqueue(options.encoder.encode(options.usageChunk));
    }
    options.controller.enqueue(options.encoder.encode("data: [DONE]\n\n"));
    options.cleanup();
    options.controller.close();
  }

  function _startGatedSseStream(options: Readonly<StartGatedSseOptions>): void {
    const encoder = new TextEncoder();
    const { signal } = options.streamOptions;
    const onAbort = (): void => {
      if (!options.isStreamClosed()) {
        options.cleanup();
        options.controller.error(signal?.reason);
      }
    };
    options.setOnAbort(onAbort);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    options.streamOptions.onChunkDelivered();
    options.controller.enqueue(
      encoder.encode(options.streamOptions.finishChunk),
    );
    void options.streamOptions.releaseUsage.then(() => {
      if (options.isStreamClosed()) {
        return;
      }
      if (signal?.aborted) {
        onAbort();
        return;
      }
      _enqueueGatedSseTail({
        controller: options.controller,
        encoder,
        usageChunk: options.streamOptions.usageChunk,
        onChunkDelivered: options.streamOptions.onChunkDelivered,
        cleanup: options.cleanup,
      });
    });
  }

  function _createGatedSseResponse(
    options: Readonly<GatedSseOptions>,
  ): Response {
    let isClosed = false;
    let onAbort = (): void => {};
    const cleanup = (): void => {
      isClosed = true;
      options.signal?.removeEventListener("abort", onAbort);
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        _startGatedSseStream({
          streamOptions: options,
          controller,
          isStreamClosed: () => {
            return isClosed;
          },
          cleanup,
          setOnAbort: (handler) => {
            onAbort = handler;
          },
        });
      },
      cancel: cleanup,
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  type GatedFinishHarnessOptions = {
    finishChunk: string;
    usageChunk?: string;
    followUpPromptTokens?: number;
  };

  async function _createGatedFinishHarness(
    options: Readonly<GatedFinishHarnessOptions>,
  ) {
    const releaseUsage = _createDeferred<void>();
    let deliveredChunks = 0;
    let attemptCount = 0;
    const harness = await _createRealProviderHarness({
      mode: "rpc",
      baseFetch: async (_input, init) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          return _createGatedSseResponse({
            finishChunk: options.finishChunk,
            usageChunk: options.usageChunk,
            releaseUsage: releaseUsage.promise,
            signal: init?.signal ?? undefined,
            onChunkDelivered: () => {
              deliveredChunks += 1;
            },
          });
        }
        return _createSseChatResponse(options.followUpPromptTokens ?? 100);
      },
    });
    return {
      harness,
      releaseUsage,
      getDeliveredChunks: () => {
        return deliveredChunks;
      },
    };
  }

  async function _issueTaggedPrimaryHeaders(
    harness: Readonly<RealProviderHarness>,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    await harness.ext.emit(
      "before_provider_headers",
      { type: "before_provider_headers", headers },
      harness.ctxHandle.ctx,
    );
    return headers;
  }

  async function _expectFollowUpTurnSucceeds(
    harness: Readonly<RealProviderHarness>,
  ): Promise<void> {
    expect(
      await harness.ext.emit(
        "input",
        { type: "input", text: "follow up" },
        harness.ctxHandle.ctx,
      ),
    ).toEqual({ action: "continue" });
    harness.ctxHandle.setSignal(new AbortController().signal);
    const headers = await _issueTaggedPrimaryHeaders(harness);
    const followUp = await _runRealProviderAttempt({
      harness,
      prompt: "healthy follow up turn",
      headers,
      maxRetries: 3,
    });
    expect(followUp.stopReason).toBe("stop");
    expect(
      await harness.ext.emit(
        "message_end",
        { type: "message_end", message: followUp },
        harness.ctxHandle.ctx,
      ),
    ).toBeUndefined();
    expect(harness.owner.getFailure()).toBeUndefined();
    expect(harness.handle.session.getSnapshot().lastVerifiedInput).toBe(100);
  }

  type GatedFinishScenarioOptions = {
    finishChunk: string;
    usageChunk?: string;
    prompt: string;
    signalMode?: "omitted" | "linked";
    shouldAbortOnChunk?: boolean;
    shouldLinkContextAbort?: boolean;
    aborted?: boolean;
  };

  async function _runGatedFinishScenario(
    options: Readonly<GatedFinishScenarioOptions>,
  ) {
    const { harness, releaseUsage, getDeliveredChunks } =
      await _createGatedFinishHarness({
        finishChunk: options.finishChunk,
        usageChunk: options.usageChunk,
      });
    const runAbort = new AbortController();
    harness.ctxHandle.setSignal(runAbort.signal);
    if (options.shouldLinkContextAbort === true) {
      harness.ctxHandle.abort.mockImplementation(() => {
        runAbort.abort();
      });
    }
    const headers = await _issueTaggedPrimaryHeaders(harness);
    const providerMessage = await _runRealProviderAttempt({
      harness,
      prompt: options.prompt,
      headers,
      maxRetries: 3,
      signal: options.signalMode === "linked" ? runAbort.signal : undefined,
      onStreamChunk: () => {
        if (options.shouldAbortOnChunk === true) {
          runAbort.abort();
        }
        releaseUsage.resolve();
      },
    });
    const finalAssistant = await _emitMessageEndAndResolveFinal({
      harness,
      providerMessage,
      aborted: options.aborted,
    });
    return {
      harness,
      runAbort,
      providerMessage,
      finalAssistant,
      deliveredChunks: getDeliveredChunks(),
    };
  }

  async function _expectBlockedGatedFinishOutcome(
    options: Readonly<{
      harness: Readonly<RealProviderHarness>;
      finalAssistant: Readonly<ResolvedAssistantOutcome>;
      expectedCode: string;
    }>,
  ): Promise<void> {
    expect(options.finalAssistant).toMatchObject({
      stopReason: "error",
      content: [],
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    });
    expect(options.harness.owner.getFailure()?.code).toBe(options.expectedCode);
    expect(
      await options.harness.ext.emit(
        "input",
        { type: "input", text: "blocked follow up" },
        options.harness.ctxHandle.ctx,
      ),
    ).toEqual({ action: "handled" });
  }

  it.each(["omitted", "linked"] as const)(
    "aborts cleanly without latching input-unverified on reason-free abort between finish and usage frames (%s signal)",
    async (signalMode) => {
      const result = await _runGatedFinishScenario({
        finishChunk: _buildFinishSseChunk({
          delta: { content: "partial reply" },
          finishReason: "stop",
        }),
        usageChunk: _buildUsageSseChunk(100),
        prompt: "abort between finish and usage",
        signalMode,
        shouldAbortOnChunk: true,
      });

      expect(result.deliveredChunks).toBe(1);
      expect(result.harness.baseFetchCalls).toHaveLength(1);
      expect(result.providerMessage.stopReason).toBe(
        signalMode === "linked" ? "aborted" : "stop",
      );
      expect(result.finalAssistant.stopReason).toBe("aborted");
      if (signalMode === "omitted") {
        expect(result.finalAssistant.content).toEqual([]);
      }
      expect(result.harness.owner.getFailure()).toBeUndefined();
      expect(result.harness.reportError).not.toHaveBeenCalled();
      expect(result.harness.handle.session.getSnapshot().isGenerating).toBe(
        false,
      );
      expect(
        result.harness.handle.session.getSnapshot().lastVerifiedInput,
      ).toBeUndefined();
      await _expectFollowUpTurnSucceeds(result.harness);
    },
  );

  it("strips executable tool calls when reason-free abort cuts off usage after a tool_calls finish frame", async () => {
    const result = await _runGatedFinishScenario({
      finishChunk: _buildFinishSseChunk({
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_abort_1",
              type: "function",
              function: { name: "write", arguments: '{"path":"a.txt"}' },
            },
          ],
        },
        finishReason: "tool_calls",
      }),
      usageChunk: _buildUsageSseChunk(100),
      prompt: "abort tool call before usage",
      shouldAbortOnChunk: true,
    });

    expect(result.deliveredChunks).toBe(1);
    expect(result.harness.baseFetchCalls).toHaveLength(1);
    expect(result.providerMessage.stopReason).toBe("toolUse");
    expect(result.finalAssistant.stopReason).toBe("aborted");
    expect(result.finalAssistant.content).toEqual([]);
    expect(result.harness.owner.getFailure()).toBeUndefined();
    expect(
      result.harness.handle.session.getSnapshot().lastVerifiedInput,
    ).toBeUndefined();
    await _expectFollowUpTurnSucceeds(result.harness);
  });

  it("preserves a previously latched failure even when reason-free abort cuts off usage after a finish frame", async () => {
    const result = await _runGatedFinishScenario({
      finishChunk: _buildFinishSseChunk({
        model: "rogue-model-99",
        delta: { content: "rogue output" },
        finishReason: "stop",
      }),
      usageChunk: _buildUsageSseChunk(100),
      prompt: "latched wire mismatch then abort",
      shouldLinkContextAbort: true,
    });

    expect(result.deliveredChunks).toBe(1);
    expect(result.runAbort.signal.aborted).toBe(true);
    expect(result.providerMessage.stopReason).toBe("stop");
    await _expectBlockedGatedFinishOutcome({
      harness: result.harness,
      finalAssistant: result.finalAssistant,
      expectedCode: "wire-model-mismatch",
    });
  });

  it("still latches input-unverified when an uncanceled stream omits the usage frame", async () => {
    const result = await _runGatedFinishScenario({
      finishChunk: _buildFinishSseChunk({
        delta: { content: "missing usage reply" },
        finishReason: "stop",
      }),
      usageChunk: undefined,
      prompt: "uncanceled missing usage control",
      aborted: false,
    });

    expect(result.deliveredChunks).toBe(1);
    expect(result.harness.baseFetchCalls).toHaveLength(1);
    expect(result.providerMessage.stopReason).toBe("stop");
    expect(result.harness.reportError).toHaveBeenCalledTimes(1);
    await _expectBlockedGatedFinishOutcome({
      harness: result.harness,
      finalAssistant: result.finalAssistant,
      expectedCode: "input-unverified",
    });
  });
});
