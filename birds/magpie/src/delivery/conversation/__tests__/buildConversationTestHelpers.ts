import {
  CONVERSATION_CANONICAL_CWD,
  CONVERSATION_ENTRY_PATH,
  createScope,
} from "../../../planning/conversation/__tests__/conversationTestHelpers.ts";
import type { FakeChildHarness } from "../../../planning/conversation/__tests__/createFakeChild.ts";
import type { ConversationTimeouts } from "../../../rpcChild/rpcChild.types.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
} from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import type { BuildStatus } from "../../buildChild/buildChild.types.ts";
import { MAGPIE_BUILD_STATUS_KEY } from "../../buildChild/buildStatusHelpers.ts";
import type {
  AskConsent,
  BuildConversation,
  BuildProgress,
} from "../buildConversation.types.ts";
import { openBuildConversation } from "../openBuildConversation.ts";

type OpenFakeBuildOptions = {
  harness: FakeChildHarness;
  askConsent?: AskConsent;
  onProgress?: (progress: BuildProgress) => void;
  signal?: AbortSignal;
  timeouts?: Partial<ConversationTimeouts>;
  onSpawn?: (args: readonly string[]) => void;
};

/** Starts opening a build conversation with a fake child. */
export function openFakeBuild(
  options: Readonly<OpenFakeBuildOptions>,
): Promise<BuildConversation> {
  const { harness, askConsent, onProgress, signal, timeouts } = options;
  return openBuildConversation({
    entry: CONVERSATION_ENTRY_PATH,
    scope: createScope(),
    buildId: BUILD_TEST_ID,
    askConsent:
      askConsent ??
      (async () => {
        return false;
      }),
    onProgress:
      onProgress ??
      (() => {
        return undefined;
      }),
    signal,
    timeouts: { shutdownGraceMs: 40, killGraceMs: 40, ...timeouts },
    generateNonce: () => {
      return BUILD_TEST_NONCE;
    },
    spawnProcess: (_command, args) => {
      options.onSpawn?.(args);
      return harness.child;
    },
    killProcessGroup: (pid, killSignal) => {
      harness.signalsReceived.push({ pid, signal: killSignal });
    },
  });
}

/** Sends one status as the build child does, or the given raw text. */
export function emitBuildStatus(
  options: Readonly<{
    harness: FakeChildHarness;
    status: Readonly<Record<string, unknown>> | string;
  }>,
): void {
  const { harness, status } = options;
  harness.emitJson({
    type: "extension_ui_request",
    id: "status",
    method: "setStatus",
    statusKey: MAGPIE_BUILD_STATUS_KEY,
    statusText: typeof status === "string" ? status : JSON.stringify(status),
  });
}

/** Builds the ready status of the fake child. */
export function createReadyStatus(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    phase: "ready",
    buildId: BUILD_TEST_ID,
    nonce: BUILD_TEST_NONCE,
    cwd: CONVERSATION_CANONICAL_CWD,
    ...overrides,
  };
}

/** Builds the settled status of step 1. */
export function createSettledStatus(
  overrides: Readonly<Partial<Extract<BuildStatus, { phase: "settled" }>>> = {},
): Extract<BuildStatus, { phase: "settled" }> {
  return {
    phase: "settled",
    buildId: BUILD_TEST_ID,
    nonce: BUILD_TEST_NONCE,
    cwd: CONVERSATION_CANONICAL_CWD,
    stepNumber: 1,
    outcome: "verified",
    ...overrides,
  };
}

/** Builds the status that names the snapshot of step 1. */
export function createSnapshotStatus(
  overrides: Readonly<
    Partial<Extract<BuildStatus, { phase: "snapshot" }>>
  > = {},
): Extract<BuildStatus, { phase: "snapshot" }> {
  return {
    phase: "snapshot",
    buildId: BUILD_TEST_ID,
    nonce: BUILD_TEST_NONCE,
    cwd: CONVERSATION_CANONICAL_CWD,
    stepNumber: 1,
    guardRunId: "a".repeat(32),
    ...overrides,
  };
}

/** Opens a build conversation whose fake child is ready. */
export async function openReadyFakeBuild(
  options: Readonly<OpenFakeBuildOptions>,
): Promise<BuildConversation> {
  const opening = openFakeBuild(options);
  emitBuildStatus({ harness: options.harness, status: createReadyStatus() });
  return opening;
}

/** Answers the newest prompt of the fake child. */
export function emitPromptResponse(
  options: Readonly<{ harness: FakeChildHarness; disposition: string }>,
): void {
  const { harness, disposition } = options;
  harness.emitJson({
    id: harness.sentPrompts.at(-1)?.["id"],
    type: "response",
    command: "prompt",
    success: true,
    data: { disposition },
  });
}
