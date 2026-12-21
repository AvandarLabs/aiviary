import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import { vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import type { LockedModelCandidate } from "../../../model/restoreMagpieModel/restoreMagpieModel.ts";
import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
} from "../../__tests__/observations.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../../readiness/readiness.ts";
import { createSessionOwner } from "../../session/session.ts";
import { MAGPIE_RUNTIME_OWNER_SYMBOL, bindSession } from "../bindSession.ts";
import type {
  BoundExtensionHandle,
  ReportRuntimeError,
} from "../bindSession.ts";
import type {
  Deferred,
  FakeContextHandle,
  FakeContextOptions,
  FakeEventHandler,
  FakeExtensionHarness,
  RecordedFetchRequest,
  StartedBindHarness,
  StartedHarnessOptions,
  StartedSessionCore,
} from "./bindSessionFixture.types.ts";

const activeHandles: BoundExtensionHandle[] = [];
const originalFetch = globalThis.fetch;

/** Tracks a bound extension handle for automatic afterEach disposal. */
export function trackHandle(
  handle: BoundExtensionHandle,
): BoundExtensionHandle {
  activeHandles.push(handle);
  return handle;
}

/** Disposes tracked handles, restores fetch, and clears the process owner. */
export async function cleanupBindSessionTest(): Promise<void> {
  vi.useRealTimers();
  await Promise.all(
    activeHandles.splice(0).map((handle) => {
      return handle.dispose();
    }),
  );
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, MAGPIE_RUNTIME_OWNER_SYMBOL);
}

/** Creates an externally controllable deferred promise for async tests. */
export function createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** Builds a prescribed Magpie model candidate with optional overrides. */
export function createLockedModel(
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

/** Builds a non-Magpie foreign model candidate for drift tests. */
export function createForeignModel(): LockedModelCandidate {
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

/** Builds a verified resident snapshot fixture with optional overrides. */
export function createResidentSnapshot(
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

/** Builds an ok ReadinessResult backed by a resident snapshot fixture. */
export function healthyReadiness(
  overrides: Readonly<Partial<VerifiedResidentSnapshot>> = {},
): ReadinessResult {
  return { ok: true, value: createResidentSnapshot(overrides) };
}

/** Builds an absent-during-session failure ReadinessResult fixture. */
export function failedReadiness(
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

/** Builds a minimal Dispatcher stub exposing only the close() spy. */
export function createFakeDispatcher(): {
  dispatcher: Dispatcher;
  close: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  const close = vi.fn(async () => {});
  return {
    // Narrow stub: bindSession only invokes close() on undici Dispatcher.
    dispatcher: { close } as unknown as Dispatcher,
    close,
  };
}

/** Builds a fake ExtensionAPI harness with event emission and setModel spy. */
export function createFakeExtension(
  setModelImpl: (model: unknown) => Promise<boolean> = async () => {
    return true;
  },
): FakeExtensionHarness {
  const handlers = new Map<string, FakeEventHandler>();
  const setModel = vi.fn(setModelImpl);
  // Narrow stub: bindSession only uses on() and setModel() on ExtensionAPI.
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

function _createFakeContextSpies() {
  return {
    abort: vi.fn(),
    shutdown: vi.fn(),
    notify: vi.fn(),
    setStatus: vi.fn(),
  };
}

/** Builds a fake pi context with mutable model, signal, and UI spies. */
export function createFakeContext(
  options: Readonly<FakeContextOptions> = {},
): FakeContextHandle {
  let activeModel =
    "initialModel" in options ? options.initialModel : createLockedModel();
  let activeSignal = options.signal;
  const spies = _createFakeContextSpies();
  const sessionDir = options.sessionDir ?? "/tmp/magpie-test-sessions";
  const ctx: Record<string, unknown> = {
    mode: options.mode ?? "rpc",
    get model() {
      return activeModel;
    },
    get signal() {
      return activeSignal;
    },
    scopedModels: options.scopedModels ?? [{ model: createLockedModel() }],
    sessionManager: {
      getSessionDir: () => {
        return sessionDir;
      },
    },
    ui: { notify: spies.notify, setStatus: spies.setStatus },
    abort: spies.abort,
    shutdown: spies.shutdown,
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
    ...spies,
  };
}

/** Builds a synthetic assistant message fixture for message_end tests. */
export function createAssistantMessage(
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
): RecordedFetchRequest {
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

/** Replaces globalThis.fetch with a recording JSON chat completion stub. */
export function installFakeChatFetch(): { requests: RecordedFetchRequest[] } {
  const requests: RecordedFetchRequest[] = [];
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

/** Binds a session with fake extension/context and emits session_start. */
export async function startBoundSession(
  options: Readonly<StartedHarnessOptions> = {},
): Promise<StartedSessionCore> {
  const owner = createSessionOwner();
  const check = vi.fn(
    options.check ??
      (async () => {
        return healthyReadiness();
      }),
  );
  const reportError = vi.fn<ReportRuntimeError>();
  const onOneShotFailure = vi.fn<() => void>();
  const ext = createFakeExtension();
  const ctxHandle = createFakeContext({ mode: options.mode ?? "rpc" });
  const handle = trackHandle(
    bindSession({
      pi: ext.pi,
      owner,
      check,
      createDispatcher: () => {
        return createFakeDispatcher().dispatcher;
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

/** Installs fake chat fetch and starts a bound session test harness. */
export async function createStartedBindHarness(
  options: Readonly<StartedHarnessOptions> = {},
): Promise<StartedBindHarness> {
  const { requests } = installFakeChatFetch();
  const core = await startBoundSession(options);
  return { ...core, requests };
}
