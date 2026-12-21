import type {
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import {
  createFakeContext,
  createFakeExtension,
  healthyReadiness,
} from "../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import type { FakeContextHandle } from "../../runtime/bindSession/__tests__/bindSessionFixture.types.ts";
import {
  createSession,
  createSessionOwner,
  type ChildSession,
  type SessionOwner,
} from "../../runtime/session/session.ts";
import type {
  Checkpoint,
  CheckpointDelta,
  CheckpointObservation,
} from "../checkpoint/checkpoint.types.ts";
import type { Workspace } from "../safety/safety.types.ts";
import { bindGuards, type BindGuardsOptions } from "./bindGuards.ts";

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

/** Full unit-test harness for standalone M4 `bindGuards` verification. */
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
  onOneShotFailure: ReturnType<typeof vi.fn<() => void>>;
};

/** Builds a fake `ExtensionAPI` adding `appendEntry` to M3's fake. */
export function createGuardTestExtension(): GuardTestExtension {
  const base = createFakeExtension();
  const appendEntry = vi.fn<(customType: string, data?: unknown) => void>();
  (base.pi as unknown as Record<string, unknown>)["appendEntry"] = appendEntry;
  return { ...base, appendEntry };
}

/** Builds a fake `ExtensionContext` on top of M3's `createFakeContext`. */
export function createGuardTestContext(
  options: Readonly<{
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
  }> = {},
): GuardTestContext {
  const base = createFakeContext({
    mode: options.mode ?? "rpc",
    signal: options.signal,
  });
  let pendingMessages = options.pendingMessages ?? false;
  const confirm = vi.fn(
    options.confirm ??
      (async () => {
        return false;
      }),
  );
  const uiRecord = base.ctx["ui"] as Record<string, unknown>;
  uiRecord["confirm"] = confirm;
  base.ctx["cwd"] = options.cwd ?? "/tmp/magpie-guards-test";
  if (options.hasUI !== undefined) {
    base.ctx["hasUI"] = options.hasUI;
  }
  base.ctx["hasPendingMessages"] = () => {
    return pendingMessages;
  };
  return {
    ...base,
    confirm,
    setPendingMessages: (pending) => {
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
  options: Readonly<{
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
    bindOverrides?: Readonly<Partial<BindGuardsOptions>>;
  }> = {},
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
  const ctxHandle = createGuardTestContext({
    mode: options.mode,
    cwd: options.cwd,
    hasUI: options.hasUI,
    signal: options.signal,
    confirm: options.confirm,
  });
  const reportError =
    vi.fn<
      (
        options: Readonly<{ command: string; message: string; fix: string }>,
      ) => void
    >();
  const onOneShotFailure = vi.fn<() => void>();
  bindGuards({
    pi: ext.pi,
    session,
    packageDir: "/tmp/magpie-home/launch/package",
    reportError,
    onOneShotFailure,
    ...options.bindOverrides,
  });
  return {
    owner,
    session,
    ext,
    ctxHandle,
    reportError,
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

/** Builds a controllable `Checkpoint` stub for progress and delta tests. */
export function createStubCheckpoint(
  options: Readonly<{
    directory?: string;
    observeImpl?: () => Promise<CheckpointObservation>;
    deltaImpl?: () => Promise<CheckpointDelta | "unknown">;
  }> = {},
): {
  checkpoint: Checkpoint;
  observe: ReturnType<typeof vi.fn<() => Promise<CheckpointObservation>>>;
  delta: ReturnType<typeof vi.fn<() => Promise<CheckpointDelta | "unknown">>>;
} {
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
  return {
    checkpoint: {
      directory:
        options.directory ?? "/tmp/magpie-home/guards/run-0123456789abcdef",
      observe,
      delta,
    },
    observe,
    delta,
  };
}

/** Emits one turn (`turn_start` -> optional `tool_call`s -> `turn_end`). */
export async function emitTurnWithTools(
  options: Readonly<{
    ext: Readonly<GuardTestExtension>;
    ctx: Record<string, unknown>;
    turnIndex: number;
    toolCalls?: readonly ToolCallEvent[];
    toolResultCount?: number;
    messageStopReason?: "stop" | "toolUse" | "aborted" | "error";
    shouldContinue?: boolean;
  }>,
): Promise<unknown[]> {
  await options.ext.emit(
    "turn_start",
    { type: "turn_start", turnIndex: options.turnIndex, timestamp: 0 },
    options.ctx,
  );
  const toolOutcomes: unknown[] = [];
  for (const toolCall of options.toolCalls ?? []) {
    toolOutcomes.push(
      await options.ext.emit("tool_call", toolCall, options.ctx),
    );
  }
  const resultCount = options.toolResultCount ?? options.toolCalls?.length ?? 0;
  const toolResults = Array.from({ length: resultCount }, (_unused, index) => {
    return {
      role: "toolResult",
      toolCallId: `tr-${options.turnIndex}-${index}`,
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 0,
    };
  });
  await options.ext.emit(
    "turn_end",
    {
      type: "turn_end",
      turnIndex: options.turnIndex,
      message: {
        role: "assistant",
        content: [],
        stopReason:
          options.messageStopReason ?? (resultCount > 0 ? "toolUse" : "stop"),
      },
      toolResults,
      messageEntryId: `msg-${options.turnIndex}`,
      toolResultEntryIds: [],
      entries: [],
      continue: options.shouldContinue ?? false,
      outcome: "completed",
    },
    options.ctx,
  );
  return toolOutcomes;
}

/** Builds a stock `read` `ToolCallEvent` with a unique path. */
export function buildReadToolCall(id: string, path: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: id,
    toolName: "read",
    input: { path },
  };
}

/** Builds a stock `read` `ToolResultEvent`. */
export function buildReadToolResult(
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

/** Casts a fake context object cleanly to `ExtensionContext`. */
export function asExtensionContext(
  ctx: Record<string, unknown>,
): ExtensionContext {
  return ctx as unknown as ExtensionContext;
}
