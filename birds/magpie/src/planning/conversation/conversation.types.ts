import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  ConversationSpawnFn,
  RpcChildState,
} from "../../rpcChild/rpcChild.types.ts";
import type {
  VisibleRead,
  VisibleReadTracker,
} from "../citations/citations.types.ts";

export type {
  ConversationChildProcess,
  ConversationSpawnFn,
  ConversationSpawnOptions,
} from "../../rpcChild/rpcChild.types.ts";

/** Authenticated assistant text and correlated stock `read` observations. */
export type ConversationPromptResult = {
  text: string;
  reads: VisibleRead[];
};

/** One guarded planning RPC conversation for serial prompts and close. */
export type Conversation = {
  prompt: (message: string) => Promise<ConversationPromptResult>;
  close: () => Promise<void>;
};

/** Options for opening one read-only guarded Magpie planning conversation. */
export type OpenConversationOptions = {
  entry: string;
  scope: WorkspaceScope;
  runId: string;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  promptTimeoutMs?: number;
  shutdownGraceMs?: number;
  killGraceMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  generateCorrelation?: () => string;
  spawnProcess?: ConversationSpawnFn;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
};

/** Mutable per-prompt correlation and settlement tracking state. */
export type ActivePromptState = {
  ordinal: number;
  commandId: string;
  responseReceived: boolean;
  started: boolean;
  candidateText: string | undefined;
  candidateError: string | undefined;
  settledStatusVerified: boolean;
  settledStatusInvalid: boolean;
  settledStatusCount: number;
  readTracker: VisibleReadTracker;
  resolve: (result: ConversationPromptResult) => void;
  reject: (error: Error) => void;
};

/** Pending startup readiness promise. */
export type StartupState = {
  resolve: () => void;
  reject: (error: Error) => void;
};

/** Shared child state plus what one planning conversation tracks itself. */
export type ConversationState = RpcChildState & {
  readonly scope: WorkspaceScope;
  readonly runId: string;
  readonly correlation: string;
  sawRuntimeStartupStatus: boolean;
  promptOrdinal: number;
  startup: StartupState | undefined;
  activePrompt: ActivePromptState | undefined;
  closePromise: Promise<void> | undefined;
};
