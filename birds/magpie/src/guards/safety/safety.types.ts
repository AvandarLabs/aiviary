import type {
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

/** Stable POSIX filesystem identity for an existing entry. */
export type FileIdentity = {
  dev: bigint;
  ino: bigint;
};

/** Result of bounded read-only Git root discovery for a directory. */
export type WorkspaceGitInfo =
  | {
      status: "repo";
      topLevel: string;
      gitDir: string;
      gitCommonDir: string;
    }
  | { status: "none" }
  | { status: "error"; reason: string };

/**
 * Read-only canonical workspace and bird-home boundary scope shared between
 * live child runs and parent-side planning or baseline scanners.
 */
export type WorkspaceScope = {
  cwd: string;
  lexicalCwd: string;
  cwdIdentity: FileIdentity;
  birdHome: string;
  birdHomeIdentity: FileIdentity | undefined;
  isCaseInsensitive: boolean;
  git: WorkspaceGitInfo;
  gitIdentities: FileIdentity[];
  rootIdentity: FileIdentity;
};

/** Validated workspace and isolated bird-home boundaries for a run. */
export type Workspace = WorkspaceScope & {
  birdHomeIdentity: FileIdentity;
  launchRoot: string;
  packageDir: string;
  childHome: string;
  tmpDir: string;
};

/** Options for constructing a validated `Workspace`. */
export type CreateWorkspaceOptions = {
  cwd: string;
  packageDir: string;
};

/** Normalization mode distinguishing pi file tools from literal shell paths. */
export type PathInputMode = "pi-file" | "pi-read" | "shell-literal";

/** Canonical and lexical metadata captured for a resolved filesystem target. */
export type ResolvedTargetSnapshot = {
  lexicalPath: string;
  canonicalPath: string;
  exists: boolean;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  isCaseInsensitive: boolean;
  identity: FileIdentity | undefined;
  ancestorPath: string;
  ancestorIdentity: FileIdentity;
  isWithinWorkspace: boolean;
  isLexicallyWithinWorkspace: boolean;
};

/** Result of component-aware path lookup against a `Workspace`. */
export type ResolvePathResult =
  | {
      ok: true;
      target: ResolvedTargetSnapshot;
      protectedReason: string | undefined;
    }
  | { ok: false; reason: string };

/** Policy decision for a single candidate mutation target. */
export type TargetClassification =
  | { decision: "refuse"; reason: string }
  | { decision: "confirm"; reason: string; target: ResolvedTargetSnapshot }
  | { decision: "allow"; target: ResolvedTargetSnapshot };

/** Parsed shell word retaining quoting, tilde, and expansion flags. */
export type ShellWord = {
  raw: string;
  value: string;
  hasExpansion: boolean;
  hasGlob: boolean;
  hasLeadingUnquotedTilde: boolean;
  hasUnresolvedTilde: boolean;
  hasQuote: boolean;
  isAssignment: boolean;
  embeddedCommands: string[];
  /** Raw text of the heredoc, on the word that names its delimiter. */
  heredocBody?: string;
};

/** Classification of a recognized shell mutation or guarded Git action. */
export type ShellActionKind =
  | "delete"
  | "delete-recursive"
  | "move-source"
  | "move-dest"
  | "copy-dest"
  | "write"
  | "redirect"
  | "git-reset-hard"
  | "git-clean-force"
  | "git-force-push"
  | "build-refused"
  | "unresolved";

/** Source operand metadata attached to copy and move destination actions. */
export type ShellSourceOperand = {
  value: string;
  hasLeadingUnquotedTilde: boolean;
  hasExpansion: boolean;
};

/** One ordered mutation or risky operation extracted from a shell command. */
export type ShellAction = {
  kind: ShellActionKind;
  label: string;
  target?: string;
  targetUnquotedTilde?: boolean;
  cwdOverride?: string;
  cwdOverrideUnquotedTilde?: boolean;
  sources?: ShellSourceOperand[];
  targetDirectoryFlag?: boolean;
  noTargetDirectoryFlag?: boolean;
  preserveParentsFlag?: boolean;
  destructive: boolean;
  alwaysConfirm: boolean;
  reason?: string;
};

/** Alias for `ShellAction` representing one extracted shell action. */
export type Action = ShellAction;

/** Canonical file target metadata returned for admitted write or edit calls. */
export type AdmittedFileTarget = {
  path: string;
  exists: boolean;
};

/** Result of rechecking authorized targets without prompting again. */
export type RevalidationResult = { ok: true } | { ok: false; reason: string };

/** Authorization decision returned before tool execution. */
export type Admission =
  | { block: true; reason: string }
  | {
      block: false;
      target?: AdmittedFileTarget;
      revalidate?: () => Promise<RevalidationResult>;
    };

/** Options for authorizing a model-issued tool call before execution. */
export type AuthorizeOptions = {
  workspace: Workspace;
  event: ToolCallEvent;
  ctx: ExtensionContext;
  remainingMs: () => number;
  isCurrent: () => boolean;
  gitEnv?: Record<string, string>;
  /** Reads shell commands under the build policy. */
  policy?: "build";
};
