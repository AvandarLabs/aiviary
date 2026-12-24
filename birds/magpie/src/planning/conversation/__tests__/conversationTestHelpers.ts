import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../../readPolicy/readPolicyStatusHelpers.ts";
import type { ConversationSpawnOptions } from "../conversation.types.ts";
import { openConversation } from "../openConversation.ts";
import type {
  AssistantMessageEndOptions,
  FakeChildHarness,
  PlanStatusEventOptions,
} from "./createFakeChild.ts";

/** Executable path expected by the conversation spawn fixture. */
export const CONVERSATION_ENTRY_PATH = "/fake/aiviary/birds/magpie/src/main.ts";
/** Run ID sent in fixture planning status events. */
export const CONVERSATION_RUN_ID = "0123456789abcdef0123456789abcdef";
/** Correlation token expected in fixture status events. */
export const CONVERSATION_CORRELATION = "fedcba9876543210fedcba9876543210";
/** Canonical workspace path used in conversation fixtures. */
export const CONVERSATION_CANONICAL_CWD = "/fake/workspace/project";
/** Isolated Magpie home used in conversation fixtures. */
export const CONVERSATION_BIRD_HOME = "/fake/homes/magpie";

/** Overrides for opening a conversation with a fake child. */
export type OpenWithHarnessOptions = {
  harness: FakeChildHarness;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  promptTimeoutMs?: number;
  shutdownGraceMs?: number;
  killGraceMs?: number;
  correlation?: string;
  env?: Readonly<Record<string, string | undefined>>;
  onSpawn?: (
    command: string,
    args: readonly string[],
    spawnOptions: Readonly<ConversationSpawnOptions>,
  ) => void;
  onKillGroup?: (pid: number, signal: NodeJS.Signals) => void;
};

/** Builds a valid synthetic `WorkspaceScope` for protocol unit tests. */
export function createScope(): WorkspaceScope {
  return {
    cwd: CONVERSATION_CANONICAL_CWD,
    lexicalCwd: CONVERSATION_CANONICAL_CWD,
    cwdIdentity: { dev: 1n, ino: 10n },
    rootIdentity: { dev: 1n, ino: 2n },
    birdHome: CONVERSATION_BIRD_HOME,
    birdHomeIdentity: { dev: 1n, ino: 20n },
    isCaseInsensitive: false,
    git: { status: "none" },
    gitIdentities: [],
  };
}

/** Creates an assistant `message_end` event with configurable blocks/stop. */
export function createAssistantMessageEnd(
  options: Readonly<AssistantMessageEndOptions>,
): Record<string, unknown> {
  const defaultContent: unknown[] = [];
  if (options.thinking !== undefined) {
    defaultContent.push({ type: "thinking", thinking: options.thinking });
  }
  if (options.text !== undefined) {
    defaultContent.push({ type: "text", text: options.text });
  }
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: options.content ?? defaultContent,
      stopReason: options.stopReason ?? "stop",
      ...(options.errorMessage !== undefined
        ? { errorMessage: options.errorMessage }
        : {}),
    },
  };
}

/** Creates an authentic `magpie-plan` `setStatus` UI request event. */
export function createPlanStatusEvent(
  options: Readonly<PlanStatusEventOptions>,
): Record<string, unknown> {
  const statusText =
    "rawStatusText" in options
      ? options.rawStatusText
      : formatPlanningStatusText({
          version: 1,
          phase: options.phase,
          runId: options.runId ?? CONVERSATION_RUN_ID,
          correlation: options.correlation ?? CONVERSATION_CORRELATION,
          cwd: options.cwd ?? CONVERSATION_CANONICAL_CWD,
          promptOrdinal: options.promptOrdinal,
        });
  return {
    type: "extension_ui_request",
    id: `ui-${options.phase}-${options.promptOrdinal}`,
    method: "setStatus",
    statusKey: options.statusKey ?? MAGPIE_PLAN_STATUS_KEY,
    statusText,
  };
}

/** Opens a conversation against `harness` with short deterministic timeouts. */
export function openWithHarness(
  options: Readonly<OpenWithHarnessOptions>,
): ReturnType<typeof openConversation> {
  return openConversation({
    entry: CONVERSATION_ENTRY_PATH,
    scope: createScope(),
    runId: CONVERSATION_RUN_ID,
    signal: options.signal,
    startupTimeoutMs: options.startupTimeoutMs ?? 500,
    promptTimeoutMs: options.promptTimeoutMs ?? 500,
    shutdownGraceMs: options.shutdownGraceMs ?? 40,
    killGraceMs: options.killGraceMs ?? 40,
    env: options.env,
    generateCorrelation: () => {
      return options.correlation ?? CONVERSATION_CORRELATION;
    },
    spawnProcess: (command, args, spawnOptions) => {
      options.onSpawn?.(command, args, spawnOptions);
      return options.harness.child;
    },
    killProcessGroup: (pid, sig) => {
      options.harness.signalsReceived.push({ pid, signal: sig });
      options.onKillGroup?.(pid, sig);
    },
  });
}
