import type {
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import type { FakeContextHandle } from "../../../runtime/bindSession/__tests__/bindSessionFixture.types.ts";
import {
  createFakeContext,
  createFakeExtension,
  healthyReadiness,
} from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import {
  createSession,
  createSessionOwner,
  type ChildSession,
  type SessionOwner,
} from "../../../runtime/session/session.ts";
import type {
  Checkpoint,
  CheckpointDelta,
  CheckpointObservation,
} from "../../checkpoint/checkpoint.types.ts";
import type { FileIdentity, Workspace } from "../../safety/safety.types.ts";
import { bindGuards } from "../bindGuards.ts";
import type { BindGuardsOptions } from "../bindGuards.types.ts";

/** Extended fake extension harness capturing `appendEntry` observations. */
export type GuardTestExtension = ReturnType<typeof createFakeExtension> & {
  appendEntry: ReturnType<
    typeof vi.fn<(customType: string, data?: unknown) => void>
  >;
};

/** Extended fake context harness with `cwd`, `hasUI`, `confirm`, and queue. */
export type GuardTestContext = FakeContextHandle & {
  confirm: ReturnType<
    typeof vi.fn<
      (
        title: string,
        message: string,
        opts?: { signal?: AbortSignal; timeout?: number },
      ) => Promise<boolean>
    >
  >;
  setPendingMessages: (pending: boolean) => void;
};

/** Full unit-test harness for standalone `bindGuards` verification. */
export type GuardTestHarness = {
  owner: SessionOwner;
  session: ChildSession;
  ext: GuardTestExtension;
  ctxHandle: GuardTestContext;
  reportError: ReturnType<
    typeof vi.fn<
      (
        options: Readonly<{ command: string; message: string; fix: string }>,
      ) => void
    >
  >;
  reportSuccess: ReturnType<typeof vi.fn<(message: string) => void>>;
  reportWarning: ReturnType<typeof vi.fn<(message: string) => void>>;
  onOneShotFailure: ReturnType<typeof vi.fn<() => void>>;
};

/** Options for building a fake `ExtensionContext` for guard tests. */
export type CreateGuardTestContextOptions = {
  mode?: "tui" | "rpc" | "json" | "print";
  cwd?: string;
  hasUI?: boolean;
  signal?: AbortSignal;
  confirm?: (
    title: string,
    message: string,
    opts?: { signal?: AbortSignal; timeout?: number },
  ) => Promise<boolean>;
  pendingMessages?: boolean;
};

/** Options for building a wired standalone `bindGuards` test harness. */
export type CreateGuardTestHarnessOptions = {
  mode?: "tui" | "rpc" | "json" | "print";
  cwd?: string;
  hasUI?: boolean;
  signal?: AbortSignal;
  confirm?: (
    title: string,
    message: string,
    opts?: { signal?: AbortSignal; timeout?: number },
  ) => Promise<boolean>;
  owner?: SessionOwner;
  startSession?: boolean;
  bindOverrides?: Partial<BindGuardsOptions>;
};

/** Options for emitting one synthetic turn with optional tool calls. */
export type EmitTurnWithToolsOptions = {
  ext: GuardTestExtension;
  ctx: Record<string, unknown>;
  turnIndex: number;
  toolCalls?: readonly ToolCallEvent[];
  toolResultCount?: number;
  messageStopReason?: "stop" | "toolUse" | "aborted" | "error" | "length";
  shouldContinue?: boolean;
};

/** Checks whether an unknown value is a mutable plain object record. */
function _isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Builds a fake `ExtensionAPI` adding `appendEntry` to the runtime fake. */
export function createGuardTestExtension(): GuardTestExtension {
  const base = createFakeExtension();
  const appendEntry = vi.fn<(customType: string, data?: unknown) => void>();
  base.pi.appendEntry = appendEntry;
  return { ...base, appendEntry };
}

/** Builds a fake `ExtensionContext` on top of `createFakeContext`. */
export function createGuardTestContext(
  options: Readonly<CreateGuardTestContextOptions> = {},
): GuardTestContext {
  const {
    mode = "rpc",
    cwd = "/tmp/magpie-guards-test",
    hasUI,
    signal,
    pendingMessages: initialPending = false,
  } = options;
  const base = createFakeContext({ mode, signal });
  let pendingMessages = initialPending;
  const confirm = vi.fn(
    options.confirm ??
      (async () => {
        return false;
      }),
  );
  const rawUi = base.ctx["ui"];
  if (_isObjectRecord(rawUi)) {
    rawUi["confirm"] = confirm;
  }
  base.ctx["cwd"] = cwd;
  if (hasUI !== undefined) {
    base.ctx["hasUI"] = hasUI;
  }
  base.ctx["hasPendingMessages"] = () => {
    return pendingMessages;
  };
  return {
    ...base,
    confirm,
    setPendingMessages: (pending: boolean) => {
      pendingMessages = pending;
    },
  };
}

/** Creates and starts a ready `ChildSession` owned by `owner`. */
export async function createReadyGuardSession(
  owner: SessionOwner = createSessionOwner(),
): Promise<{ owner: SessionOwner; session: ChildSession }> {
  const session = createSession({
    owner,
    check: async () => {
      return healthyReadiness();
    },
    publish: () => {},
    onFailure: () => {},
    onDispose: async () => {},
  });
  await session.start();
  return { owner, session };
}

/** Creates a wired standalone `bindGuards` test harness. */
export async function createGuardTestHarness(
  options: Readonly<CreateGuardTestHarnessOptions> = {},
): Promise<GuardTestHarness> {
  const owner = options.owner ?? createSessionOwner();
  const session = createSession({
    owner,
    check: async () => {
      return healthyReadiness();
    },
    publish: () => {},
    onFailure: () => {},
    onDispose: async () => {},
  });
  if (options.startSession !== false) {
    await session.start();
  }
  const ext = createGuardTestExtension();
  const ctxHandle = createGuardTestContext(options);
  const reportError =
    vi.fn<
      (
        options: Readonly<{ command: string; message: string; fix: string }>,
      ) => void
    >();
  const reportSuccess = vi.fn<(message: string) => void>();
  const reportWarning = vi.fn<(message: string) => void>();
  const onOneShotFailure = vi.fn<() => void>();
  bindGuards({
    pi: ext.pi,
    session,
    packageDir: "/tmp/magpie-home/launch/package",
    reportError,
    reportSuccess,
    reportWarning,
    onOneShotFailure,
    ...options.bindOverrides,
  });
  return {
    owner,
    session,
    ext,
    ctxHandle,
    reportError,
    reportSuccess,
    reportWarning,
    onOneShotFailure,
  };
}

/** Builds a minimal valid `Workspace` stub for isolated unit tests. */
export function createStubWorkspace(
  cwd = "/tmp/magpie-guards-test",
  birdHome = "/tmp/magpie-home",
): Workspace {
  return {
    cwd,
    lexicalCwd: cwd,
    cwdIdentity: { dev: 1n, ino: 10n },
    birdHome,
    birdHomeIdentity: { dev: 1n, ino: 20n },
    launchRoot: `${birdHome}/launch`,
    packageDir: `${birdHome}/launch/package`,
    childHome: `${birdHome}/launch/home`,
    tmpDir: `${birdHome}/launch/tmp`,
    isCaseInsensitive: false,
    git: { status: "none" },
    gitIdentities: [],
    rootIdentity: { dev: 1n, ino: 1n },
  };
}

/** Options for building a controllable `Checkpoint` stub in unit tests. */
export type CreateStubCheckpointOptions = {
  directory?: string;
  observeImpl?: () => Promise<CheckpointObservation>;
  deltaImpl?: () => Promise<CheckpointDelta | "unknown">;
  scanImpl?: (declarationDigest: string) => Promise<string>;
  runId?: string;
  runDirectoryIdentity?: FileIdentity;
  manifestIdentity?: FileIdentity;
  manifestSha256?: string;
  sourceMode?: "git" | "plain";
  omissions?: Record<string, number>;
};

/** Derives a run ID from a `run-<hex>` stub directory when omitted. */
function _deriveStubRunId(directory: string): string {
  const match = /\/run-([0-9a-f]{16,64})$/.exec(directory);
  return match?.[1] ?? "0123456789abcdef";
}

/** Builds a frozen `TreeIdentity` stub paired with its Vitest `scan` spy. */
function _createStubTree(
  options: Readonly<{
    directory: string;
    stubOptions: CreateStubCheckpointOptions;
  }>,
): {
  tree: Checkpoint["tree"];
  scan: ReturnType<
    typeof vi.fn<(declarationDigest: string) => Promise<string>>
  >;
} {
  const { directory, stubOptions } = options;
  const scan = vi.fn<(declarationDigest: string) => Promise<string>>(
    stubOptions.scanImpl ??
      (async () => {
        return "0".repeat(64);
      }),
  );
  const runDirectoryIdentity = Object.freeze({
    ...(stubOptions.runDirectoryIdentity ?? { dev: 1n, ino: 30n }),
  });
  const manifestIdentity = Object.freeze({
    ...(stubOptions.manifestIdentity ?? { dev: 1n, ino: 31n }),
  });
  return {
    tree: Object.freeze({
      runId: stubOptions.runId ?? _deriveStubRunId(directory),
      runDirectoryIdentity,
      manifestIdentity,
      manifestSha256: stubOptions.manifestSha256 ?? "0".repeat(64),
      sourceMode: stubOptions.sourceMode ?? "plain",
      omissions: Object.freeze({ ...(stubOptions.omissions ?? {}) }),
      scan,
    }),
    scan,
  };
}

/** Builds a controllable `Checkpoint` stub for checkpoint and tree tests. */
export function createStubCheckpoint(
  options: Readonly<CreateStubCheckpointOptions> = {},
): {
  checkpoint: Checkpoint;
  observe: ReturnType<typeof vi.fn<() => Promise<CheckpointObservation>>>;
  delta: ReturnType<typeof vi.fn<() => Promise<CheckpointDelta | "unknown">>>;
  scan: ReturnType<
    typeof vi.fn<(declarationDigest: string) => Promise<string>>
  >;
} {
  const directory =
    options.directory ?? "/tmp/magpie-home/guards/run-0123456789abcdef";
  const observe = vi.fn<() => Promise<CheckpointObservation>>(
    options.observeImpl ??
      (async () => {
        return "unchanged";
      }),
  );
  const delta = vi.fn<() => Promise<CheckpointDelta | "unknown">>(
    options.deltaImpl ??
      (async () => {
        return { added: 0, changed: 0, deleted: 0 };
      }),
  );
  const { tree, scan } = _createStubTree({ directory, stubOptions: options });
  return {
    checkpoint: { directory, tree, observe, delta },
    observe,
    delta,
    scan,
  };
}

/** Builds synthetic `toolResult` list for `turn_end` fixtures. */
function _makeSyntheticToolResults(
  options: Readonly<{ turnIndex: number; count: number }>,
): Array<Record<string, unknown>> {
  return Array.from({ length: options.count }, (_unused, index) => {
    return {
      role: "toolResult",
      toolCallId: `tr-${options.turnIndex}-${index}`,
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 0,
    };
  });
}

/** Emits one turn (`turn_start` -> optional `tool_call`s -> `turn_end`). */
export async function emitTurnWithTools(
  options: Readonly<EmitTurnWithToolsOptions>,
): Promise<unknown[]> {
  const {
    ext,
    ctx,
    turnIndex,
    toolCalls = [],
    toolResultCount = toolCalls.length,
    messageStopReason = toolResultCount > 0 ? "toolUse" : "stop",
    shouldContinue = false,
  } = options;
  await ext.emit(
    "turn_start",
    { type: "turn_start", turnIndex, timestamp: 0 },
    ctx,
  );
  const toolOutcomes: unknown[] = [];
  for (const toolCall of toolCalls) {
    toolOutcomes.push(await ext.emit("tool_call", toolCall, ctx));
  }
  await ext.emit(
    "turn_end",
    {
      type: "turn_end",
      turnIndex,
      message: {
        role: "assistant",
        content: [],
        stopReason: messageStopReason,
      },
      toolResults: _makeSyntheticToolResults({
        turnIndex,
        count: toolResultCount,
      }),
      messageEntryId: `msg-${turnIndex}`,
      toolResultEntryIds: [],
      entries: [],
      continue: shouldContinue,
      outcome: "completed",
    },
    ctx,
  );
  return toolOutcomes;
}

/** Builds a stock `read` `ToolCallEvent` with a unique path. */
export function makeReadToolCallFromPath(
  id: string,
  path: string,
): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: id,
    toolName: "read",
    input: { path },
  };
}

/** Builds a stock `read` `ToolResultEvent`. */
export function makeReadToolResultFromPath(
  id: string,
  path: string,
  isError = false,
): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId: id,
    toolName: "read",
    input: { path },
    content: [{ type: "text", text: "content" }],
    details: undefined,
    isError,
  };
}

/** Casts a minimal fake context object to `ExtensionContext` for unit tests. */
export function asExtensionContext(
  ctx: Record<string, unknown>,
): ExtensionContext {
  // Test double provides only the ExtensionContext properties read by guards.
  return ctx as unknown as ExtensionContext;
}

/** Tracks active sessions and temp directory cleanups across a guard suite. */
export function createGuardSuiteTracker(): {
  trackSession: (session: ChildSession) => ChildSession;
  trackCleanup: (cleanup: () => Promise<void>) => void;
  cleanupAll: () => Promise<void>;
} {
  const activeSessions: ChildSession[] = [];
  const cleanups: Array<() => Promise<void>> = [];
  return {
    trackSession: (session) => {
      activeSessions.push(session);
      return session;
    },
    trackCleanup: (cleanup) => {
      cleanups.push(cleanup);
    },
    cleanupAll: async () => {
      vi.useRealTimers();
      await Promise.all(
        activeSessions.splice(0).map((session) => {
          return session.dispose();
        }),
      );
      await Promise.all(
        cleanups.splice(0).map((cleanup) => {
          return cleanup();
        }),
      );
    },
  };
}
