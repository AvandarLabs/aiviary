import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  ConversationSpawnFn,
  ConversationTimeouts,
} from "../../rpcChild/rpcChild.types.ts";
import type { RpcConversationState } from "../../rpcChild/rpcConversationHelpers.ts";
import type { BuildStatus } from "../buildChild/buildChild.types.ts";

/**
 * Asks a person whether a risky command may run.
 *
 * `signal` aborts once the answer no longer matters, so that the question can
 * be taken off the screen. Only `true` approves.
 */
export type AskConsent = (
  options: Readonly<{ title: string; message: string; signal: AbortSignal }>,
) => Promise<boolean>;

/** What a build child is doing, safe to print on one line. */
export type BuildProgress =
  | { kind: "tool"; name: string; target?: string }
  | { kind: "compaction" };

/** How a child says that one step ended. */
export type SettledBuildStatus = Extract<BuildStatus, { phase: "settled" }>;

/** One guarded build child that runs steps one after another. */
export type BuildConversation = {
  nonce: string;
  /** Runs the step in `step.json`: a prompt, or only checks without one. */
  sendStep: (
    options: Readonly<{ stepNumber: number; message?: string }>,
  ) => Promise<SettledBuildStatus>;
  close: () => Promise<void>;
};

/** Options for opening one build child. The last three are for tests. */
export type OpenBuildConversationOptions = {
  entry: string;
  scope: WorkspaceScope;
  buildId: string;
  askConsent: AskConsent;
  onProgress: (progress: BuildProgress) => void;
  signal?: AbortSignal;
  env?: Readonly<Record<string, string | undefined>>;
  timeouts?: Partial<ConversationTimeouts>;
  generateNonce?: () => string;
  spawnProcess?: ConversationSpawnFn;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
};

/** What is known about the step that is running. */
export type ActiveStep = {
  readonly stepNumber: number;
  readonly commandId: string;
  readonly isMeasurement: boolean;
  /** IDs of the questions asked so far, because each is answered once. */
  readonly consentIds: Set<string>;
  /** Aborts when the step ends, which withdraws an open question. */
  readonly endController: AbortController;
  readonly resolve: (status: SettledBuildStatus) => void;
  readonly reject: (error: Error) => void;
  responseReceived: boolean;
  settledStatus: SettledBuildStatus | undefined;
};

/** Shared child state plus what one build conversation tracks itself. */
export type BuildConversationState = RpcConversationState & {
  readonly scope: WorkspaceScope;
  readonly buildId: string;
  readonly nonce: string;
  readonly askConsent: AskConsent;
  readonly onProgress: (progress: BuildProgress) => void;
  activeStep: ActiveStep | undefined;
};
