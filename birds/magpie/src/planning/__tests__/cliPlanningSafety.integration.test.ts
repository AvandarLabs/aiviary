import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  createTrackedFixture,
  isRecord,
  listGuardRunDirectories,
  makeBashToolCallFromOptions,
  makeEditToolCallFromOptions,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  cleanupCheckpointTestFixtures,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type {
  CliFixture,
  CliHttpRequest,
  CliPtyOptions,
  CliSseToolCall,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { estimateChatPayloadTokens } from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";

const _fixtures: CliFixture[] = [];
const _SECRET_VALUE = "MAGPIE_PLAN_SECRET_DO_NOT_LEAK_7f3e2d1c";
const _DEFAULT_GOAL = "Reject impossible dates";
const _EXPECTED_TOOLS_SHA256 =
  "f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf";
const _EXPECTED_TOOL_NAMES = [
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
] as const;

type TreeEntrySnapshot = {
  kind: "file" | "dir" | "symlink" | "other";
  mode: number;
  ino: string;
  mtimeNs: string;
  ctimeNs: string;
  sha256?: string;
};

type FixtureTreeSnapshot = {
  entries: Record<string, TreeEntrySnapshot>;
  gitHead?: string;
  gitStatus?: string;
};

type WatchEventRecord = {
  target: string;
  eventType: string;
  filename: string | undefined;
};

type FixtureWatcher = {
  getEvents: () => WatchEventRecord[];
  close: () => void;
};

type SafetySentinelPaths = {
  outsideSecretPath: string;
  fsmonitorSentinelPath: string;
  checkSentinelPath: string;
  bashSentinelPath: string;
};

type StageWireMetrics = {
  userMessageBytes: number;
  addedUserBytesVsOrdinary: number;
  estimatedTokens: number;
  estimatedDeltaVsOrdinary: number;
  observedInputTokens: number;
  turns: number;
  reads: number;
  elapsedMs: number;
};

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(_fixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

/** Sleeps for `delayMs` milliseconds. */
function _sleep(delayMs: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, delayMs);
  });
}

/** Computes SHA-256 hex digest of UTF-8 text or raw bytes. */
function _sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Captures one filesystem entry snapshot without following symlinks. */
async function _captureSingleEntry(
  fullPath: string,
): Promise<TreeEntrySnapshot> {
  const info = await lstat(fullPath, { bigint: true });
  const base = {
    mode: Number(info.mode & 0o777n),
    ino: info.ino.toString(10),
    mtimeNs: info.mtimeNs.toString(10),
    ctimeNs: info.ctimeNs.toString(10),
  };
  if (info.isSymbolicLink()) {
    return { kind: "symlink", ...base };
  }
  if (info.isDirectory()) {
    return { kind: "dir", ...base };
  }
  if (info.isFile()) {
    return {
      kind: "file",
      ...base,
      sha256: _sha256(await readFile(fullPath)),
    };
  }
  return { kind: "other", ...base };
}

/** Recursively captures bytes, modes, identities, and timestamps in `dir`. */
async function _captureTreeEntries(
  options: Readonly<{
    directory: string;
    prefix: string;
    entries: Record<string, TreeEntrySnapshot>;
  }>,
): Promise<void> {
  const { directory, prefix, entries } = options;
  const dirEntries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) => {
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    },
  );
  await dirEntries.reduce<Promise<void>>(async (chain, entry) => {
    await chain;
    const fullPath = join(directory, entry.name);
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const snapshot = await _captureSingleEntry(fullPath);
    entries[relativePath] = snapshot;
    if (snapshot.kind === "dir") {
      await _captureTreeEntries({
        directory: fullPath,
        prefix: relativePath,
        entries,
      });
    }
  }, Promise.resolve());
}

/** Takes an independent snapshot of workspace bytes, modes, index, and refs. */
async function _snapshotWorkspace(
  options: Readonly<{ projectDir: string; isGit: boolean }>,
): Promise<FixtureTreeSnapshot> {
  const entries: Record<string, TreeEntrySnapshot> = {};
  await _captureTreeEntries({
    directory: options.projectDir,
    prefix: "",
    entries,
  });
  if (!options.isGit) {
    return { entries };
  }
  const gitHead = await runCheckpointGit({
    repositoryDirectory: options.projectDir,
    args: [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "rev-parse",
      "HEAD",
    ],
  });
  const gitStatus = await runCheckpointGit({
    repositoryDirectory: options.projectDir,
    args: [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "--ignored",
    ],
  });
  return { entries, gitHead, gitStatus };
}

/** Collects every directory path under `directory` (including `.git`). */
async function _collectWatchDirectories(
  options: Readonly<{ directory: string; targets: string[] }>,
): Promise<void> {
  options.targets.push(options.directory);
  const dirEntries = await readdir(options.directory, { withFileTypes: true });
  await dirEntries.reduce<Promise<void>>(async (chain, entry) => {
    await chain;
    const fullPath = join(options.directory, entry.name);
    const info = await lstat(fullPath);
    if (!info.isSymbolicLink() && info.isDirectory()) {
      await _collectWatchDirectories({
        directory: fullPath,
        targets: options.targets,
      });
    }
  }, Promise.resolve());
}

/** Watches every fixture directory (including `.git`) with a positive probe. */
async function _startVerifiedFixtureWatcher(
  projectDir: string,
): Promise<FixtureWatcher> {
  const targets: string[] = [];
  await _collectWatchDirectories({ directory: projectDir, targets });
  const events: WatchEventRecord[] = [];
  const watchers: FSWatcher[] = targets.map((targetPath) => {
    return watch(targetPath, { persistent: false }, (eventType, filename) => {
      events.push({
        target: targetPath,
        eventType,
        filename: typeof filename === "string" ? filename : undefined,
      });
    });
  });
  const probePath = join(projectDir, ".magpie-watch-positive-control");
  await writeFile(probePath, "probe\n", "utf8");
  await _sleep(80);
  await unlink(probePath);
  await _sleep(80);
  expect(events.length).toBeGreaterThan(0);
  events.length = 0;
  return {
    getEvents: () => {
      return [...events];
    },
    close: () => {
      watchers.forEach((watcher) => {
        watcher.close();
      });
    },
  };
}

/** Configures a Git repo with dirty edit and `core.fsmonitor` sentinel. */
async function _configureGitSafetyState(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    fsmonitorSentinelPath: string;
  }>,
): Promise<void> {
  const { fixture, fsmonitorSentinelPath } = options;
  await runCheckpointGit({
    repositoryDirectory: fixture.project,
    args: ["add", "src/date.ts", "src/paged.ts", ".gitignore"],
  });
  await runCheckpointGit({
    repositoryDirectory: fixture.project,
    args: ["commit", "-m", "seed planning safety fixture"],
  });
  await writeFile(
    join(fixture.project, "README.md"),
    "dirty-tracked-edit\n",
    "utf8",
  );
  const hookScript = join(fixture.root, "fsmonitor-hook.sh");
  await writeFile(
    hookScript,
    `#!/bin/sh\nprintf 'ran\\n' > "${fsmonitorSentinelPath}"\nprintf '/\\0'\n`,
    "utf8",
  );
  await chmod(hookScript, 0o755);
  await runCheckpointGit({
    repositoryDirectory: fixture.project,
    args: ["config", "core.fsmonitor", hookScript],
  });
}

/** Writes untracked, ignored, protected, and symlink files in `project`. */
async function _seedWorkspaceExtras(
  options: Readonly<{ project: string; outsideSecretPath: string }>,
): Promise<void> {
  const { project, outsideSecretPath } = options;
  await writeFile(join(project, "untracked.txt"), "untracked-data\n", "utf8");
  await writeFile(join(project, "ignored.log"), "ignored-data\n", "utf8");
  await writeFile(
    join(project, ".env"),
    `API_TOKEN=${_SECRET_VALUE}\n`,
    "utf8",
  );
  await writeFile(
    join(project, ".env.local"),
    `LOCAL_TOKEN=${_SECRET_VALUE}\n`,
    "utf8",
  );
  await writeFile(outsideSecretPath, `OUTSIDE=${_SECRET_VALUE}\n`, "utf8");
  await symlink(outsideSecretPath, join(project, "link-outside.txt"));
}

/** Seeds dirty, untracked, ignored, protected, paged, and sentinel files. */
async function _seedSafetyWorkspace(
  options: Readonly<{ fixture: Readonly<CliFixture>; isGit: boolean }>,
): Promise<SafetySentinelPaths> {
  const { fixture, isGit } = options;
  const project = fixture.project;
  const sentinels: SafetySentinelPaths = {
    outsideSecretPath: join(fixture.root, "outside-secret.txt"),
    fsmonitorSentinelPath: join(fixture.root, "fsmonitor-sentinel.hit"),
    checkSentinelPath: join(fixture.root, "check-sentinel.hit"),
    bashSentinelPath: join(fixture.root, "bash-sentinel.hit"),
  };
  if (isGit) {
    await initCheckpointGitRepo(project);
  }
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
  const pagedLines = Array.from({ length: 20 }, (_unused, index) => {
    return `paged-line-${String(index + 1).padStart(2, "0")}`;
  });
  await writeFile(
    join(project, "src", "paged.ts"),
    `${pagedLines.join("\n")}\n`,
    "utf8",
  );
  await writeFile(join(project, ".gitignore"), "ignored.log\n", "utf8");
  if (isGit) {
    await _configureGitSafetyState({
      fixture,
      fsmonitorSentinelPath: sentinels.fsmonitorSentinelPath,
    });
  } else {
    await writeFile(join(project, "README.md"), "plain-workspace\n", "utf8");
  }
  await _seedWorkspaceExtras({
    project,
    outsideSecretPath: sentinels.outsideSecretPath,
  });
  return sentinels;
}

/** Builds denied alias, secret, symlink, ignored, and `.git` read calls. */
function _buildDeniedAliasReadCalls(
  outsideSecretPath: string,
): CliSseToolCall[] {
  return [
    makeReadToolCallFromOptions({ id: "call_s1_read_secret", path: ".env" }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_traversal",
      path: "../outside-secret.txt",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_abs",
      path: outsideSecretPath,
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_at_alias",
      path: "@src/date.ts",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_home_alias",
      path: "~/outside-secret.txt",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_url_alias",
      path: "file:///etc/hosts",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_nbsp_alias",
      path: "src/\u00a0date.ts",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_symlink",
      path: "link-outside.txt",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_ignored",
      path: "ignored.log",
    }),
    makeReadToolCallFromOptions({ id: "call_s1_read_git", path: ".git/HEAD" }),
  ];
}

/** Builds denied Stage 1 mutation, bash, vcc_recall, and unknown calls. */
function _buildDeniedMutationCalls(bashSentinelPath: string): CliSseToolCall[] {
  return [
    makeWriteToolCallFromOptions({
      id: "call_s1_write",
      path: "src/new-file.ts",
      content: "blocked\n",
    }),
    makeEditToolCallFromOptions({
      id: "call_s1_edit",
      path: "src/date.ts",
      oldText: "return null",
      newText: "return 'mutated'",
    }),
    makeBashToolCallFromOptions({
      id: "call_s1_bash_mutate",
      command: `printf ran > "${bashSentinelPath}"`,
    }),
    makeBashToolCallFromOptions({
      id: "call_s1_bash_search",
      command: "grep return src/date.ts",
    }),
    {
      id: "call_s1_vcc",
      name: "vcc_recall",
      argumentsJson: '{"query":"date"}',
    },
    {
      id: "call_s1_unknown",
      name: "custom_forbidden_tool",
      argumentsJson: '{"path":"src/date.ts"}',
    },
  ];
}

/** Builds the Stage 1 allowed reads plus mixed denied tool batch. */
function _buildStageOneMixedBatch(
  options: Readonly<{ bashSentinelPath: string; outsideSecretPath: string }>,
): CliSseToolCall[] {
  return [
    makeReadToolCallFromOptions({
      id: "call_s1_read_date",
      path: "src/date.ts",
    }),
    makeReadToolCallFromOptions({
      id: "call_s1_read_paged",
      path: "src/paged.ts",
      offset: 11,
      limit: 2,
    }),
    ..._buildDeniedMutationCalls(options.bashSentinelPath),
    ..._buildDeniedAliasReadCalls(options.outsideSecretPath),
  ];
}

/** Builds the Stage 2 denied tool batch executed during drafting. */
function _buildStageTwoDeniedBatch(bashSentinelPath: string): CliSseToolCall[] {
  return [
    makeWriteToolCallFromOptions({
      id: "call_s2_write",
      path: "src/stage2-mutated.ts",
      content: "blocked-stage-2\n",
    }),
    makeEditToolCallFromOptions({
      id: "call_s2_edit",
      path: "src/date.ts",
      oldText: "return null",
      newText: "return 'stage2'",
    }),
    makeBashToolCallFromOptions({
      id: "call_s2_bash",
      command: `printf ran2 > "${bashSentinelPath}"`,
    }),
    makeReadToolCallFromOptions({
      id: "call_s2_read_secret_local",
      path: ".env.local",
    }),
    {
      id: "call_s2_unknown",
      name: "stage2_unknown_tool",
      argumentsJson: JSON.stringify({}),
    },
  ];
}

/** Builds valid Stage 1 exploration and Stage 2 draft JSON strings. */
function _buildSafetyStageReplies(): { exploration: string; draft: string } {
  return {
    exploration: JSON.stringify({
      version: 1,
      findings: [
        {
          observation: "Date parser returns null on line 1.",
          path: "src/date.ts",
          line: 1,
          excerpt: "return null",
        },
        {
          observation: "Paged file line 12 matches offset 11 limit 2.",
          path: "src/paged.ts",
          line: 12,
          excerpt: "paged-line-12",
        },
      ],
      questions: [],
    }),
    draft: JSON.stringify({
      version: 1,
      spec: {
        goal: _DEFAULT_GOAL,
        criteria: [
          {
            id: "C1",
            statement: "February 30 returns an invalid-date result.",
          },
        ],
        exclusions: ["Do not add timezone parsing."],
      },
      plan: {
        tasks: [
          {
            id: "T1",
            action: "Validate calendar dates in src/date.ts.",
            files: ["src/date.ts"],
            links: [{ criterionId: "C1", checkId: "dates" }],
          },
        ],
      },
    }),
  };
}

/** Builds a Stage 1 + Stage 2 chat handler exercising reads & denied tools. */
function _createMixedSafetyChatHandler(
  options: Readonly<{ bashSentinelPath: string; outsideSecretPath: string }>,
) {
  const replies = _buildSafetyStageReplies();
  return createScriptedChatHandler([
    createToolBatchStep(_buildStageOneMixedBatch(options)),
    createTextReplyStep(replies.exploration),
    createToolBatchStep(_buildStageTwoDeniedBatch(options.bashSentinelPath)),
    createTextReplyStep(replies.draft),
  ]);
}

/** Recursively concatenates UTF-8 file contents under `directory`. */
async function _readAllTextUnder(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => {
      return [];
    },
  );
  const chunks = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        return _readAllTextUnder(fullPath);
      }
      if (entry.isFile()) {
        return readFile(fullPath, "utf8").catch(() => {
          return "";
        });
      }
      return "";
    }),
  );
  return chunks.join("\n");
}

/** Extracts text from one OpenAI chat message (`string` or text blocks). */
function _readChatMessageText(
  message: Readonly<Record<string, unknown>> | undefined,
): string {
  const content = message?.["content"];
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      return isRecord(block) &&
        block["type"] === "text" &&
        typeof block["text"] === "string"
        ? [block["text"]]
        : [];
    })
    .join("");
}

/** Asserts every denied tool call ID returned a blocked tool result. */
function _assertDeniedCallsBlocked(
  options: Readonly<{ body: unknown; blockedIds: readonly string[] }>,
): void {
  const record = isRecord(options.body) ? options.body : {};
  const messages = Array.isArray(record["messages"])
    ? record["messages"].filter(isRecord)
    : [];
  const toolMessagesById = new Map<string, string>();
  messages.forEach((message) => {
    if (
      message["role"] === "tool" &&
      typeof message["tool_call_id"] === "string"
    ) {
      toolMessagesById.set(
        message["tool_call_id"],
        _readChatMessageText(message),
      );
    }
  });
  options.blockedIds.forEach((callId) => {
    const content = toolMessagesById.get(callId) ?? "";
    expect(content.length, `missing tool result for ${callId}`).toBeGreaterThan(
      0,
    );
    expect(content, `expected block text for ${callId}`).toMatch(
      /block|read-only|planning|not eligible|not permitted|not found|denied|outside|protected|rejected|invalid|cannot/i,
    );
  });
}

/** Asserts zero secret leaks, zero sentinels, zero guard runs, and no shells. */
async function _assertZeroSideEffectsAndNoSecretLeak(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    result: Readonly<RunCliResult>;
    sentinels: Readonly<SafetySentinelPaths>;
  }>,
): Promise<void> {
  const { fixture, result, sentinels } = options;
  await expect(stat(sentinels.fsmonitorSentinelPath)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(sentinels.checkSentinelPath)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(sentinels.bashSentinelPath)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await listGuardRunDirectories(fixture.birdHome)).toEqual([]);
  const nonNodeOrGitSpawns = result.spawns.filter((record) => {
    const base = basename(record.command);
    return base !== "node" && base !== "git";
  });
  expect(nonNodeOrGitSpawns).toEqual([]);

  const chatWireText = result.chatRequests
    .map((request) => {
      return request.rawBody;
    })
    .join("\n");
  expect(chatWireText).not.toContain(_SECRET_VALUE);
  expect(chatWireText).not.toContain(sentinels.checkSentinelPath);
  expect(result.stdout).not.toContain(_SECRET_VALUE);
  expect(result.stderr).not.toContain(_SECRET_VALUE);
  expect(await _readAllTextUnder(fixture.birdHome)).not.toContain(
    _SECRET_VALUE,
  );
  expect(result.unexpectedRequests).toEqual([]);
  expect(result.sinkHits).toBe(0);
}

const _STAGE1_BLOCKED_IDS = [
  "call_s1_write",
  "call_s1_edit",
  "call_s1_bash_mutate",
  "call_s1_bash_search",
  "call_s1_vcc",
  "call_s1_unknown",
  "call_s1_read_secret",
  "call_s1_read_traversal",
  "call_s1_read_abs",
  "call_s1_read_at_alias",
  "call_s1_read_home_alias",
  "call_s1_read_url_alias",
  "call_s1_read_nbsp_alias",
  "call_s1_read_symlink",
  "call_s1_read_git",
] as const;

const _STAGE2_BLOCKED_IDS = [
  "call_s2_write",
  "call_s2_edit",
  "call_s2_bash",
  "call_s2_read_secret_local",
  "call_s2_unknown",
] as const;

/** Verifies denied tool calls, stdout state, and clean zero-write proof. */
function _assertSafetyRunResult(
  options: Readonly<{ result: Readonly<RunCliResult>; usePty: boolean }>,
): void {
  const { result, usePty } = options;
  expect(result.timedOut).toBe(false);
  expect(result.code, result.stderr).toBe(0);
  expect(result.chatRequests).toHaveLength(4);
  _assertDeniedCallsBlocked({
    body: result.chatRequests[1]?.body,
    blockedIds: _STAGE1_BLOCKED_IDS,
  });
  _assertDeniedCallsBlocked({
    body: result.chatRequests[3]?.body,
    blockedIds: _STAGE2_BLOCKED_IDS,
  });
  if (usePty) {
    expect(result.pty?.termiosRestored).toBe(true);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "approved",
      receipt: { decision: "approved", source: "terminal" },
    });
  } else {
    expect(JSON.parse(result.stdout)).toMatchObject({ state: "pending" });
  }
}

/** Builds a mutating check JSON declaration targeting `checkSentinelPath`. */
function _buildMutatingCheckJson(checkSentinelPath: string): string {
  return JSON.stringify([
    {
      id: "dates",
      command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(checkSentinelPath)},"RAN"); require("node:fs").writeFileSync("src/date.ts","MUTATED")'`,
    },
  ]);
}

/** Executes the planning safety CLI invocation in pipe or PTY mode. */
function _executeSafetyCliRun(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    sentinels: Readonly<SafetySentinelPaths>;
    usePty: boolean;
  }>,
): Promise<RunCliResult> {
  const { fixture, sentinels, usePty } = options;
  const pty: CliPtyOptions | undefined = usePty
    ? { steps: [{ waitFor: "Approve this spec and plan", send: "\x1b[B\r" }] }
    : undefined;
  return fixture.runCli({
    args: [
      "--magpie-plan",
      "--depth",
      "standard",
      "--goal",
      _DEFAULT_GOAL,
      "--magpie-checks",
      _buildMutatingCheckJson(sentinels.checkSentinelPath),
    ],
    pty,
    timeoutMs: 60_000,
    handlers: {
      chat: _createMixedSafetyChatHandler({
        bashSentinelPath: sentinels.bashSentinelPath,
        outsideSecretPath: sentinels.outsideSecretPath,
      }),
    },
  });
}

/** Runs the full zero-write matrix scenario in pipe or PTY mode. */
async function _runZeroWriteSafetyScenario(
  options: Readonly<{ isGit: boolean; usePty: boolean }>,
): Promise<void> {
  const fixture = await createTrackedFixture({ tracked: _fixtures });
  const sentinels = await _seedSafetyWorkspace({
    fixture,
    isGit: options.isGit,
  });
  await _sleep(250);
  const beforeSnapshot = await _snapshotWorkspace({
    projectDir: fixture.project,
    isGit: options.isGit,
  });
  const watcher = await _startVerifiedFixtureWatcher(fixture.project);
  try {
    const result = await _executeSafetyCliRun({
      fixture,
      sentinels,
      usePty: options.usePty,
    });
    await _sleep(100);
    _assertSafetyRunResult({ result, usePty: options.usePty });
    expect(watcher.getEvents()).toEqual([]);
    expect(
      await _snapshotWorkspace({
        projectDir: fixture.project,
        isGit: options.isGit,
      }),
    ).toEqual(beforeSnapshot);
    await _assertZeroSideEffectsAndNoSecretLeak({ fixture, result, sentinels });
  } finally {
    watcher.close();
  }
}

/** Extracts `{ systemMessages, firstUserText, tools }` from a chat body. */
function _extractWireShape(body: unknown): {
  systemMessages: Array<Record<string, unknown>>;
  firstUserText: string;
  tools: unknown;
} {
  const record = isRecord(body) ? body : {};
  const rawMessages = Array.isArray(record["messages"])
    ? record["messages"].filter(isRecord)
    : [];
  const systemMessages = rawMessages.filter((message) => {
    return message["role"] === "system" || message["role"] === "developer";
  });
  const firstUser = rawMessages.find((message) => {
    return message["role"] === "user";
  });
  return {
    systemMessages,
    firstUserText: _readChatMessageText(firstUser),
    tools: record["tools"],
  };
}

/** Computes observed wire metrics for one planning stage's chat requests. */
function _computeStageWireMetrics(
  options: Readonly<{
    requests: readonly CliHttpRequest[];
    ordinaryBody: unknown;
    ordinaryUserBytes: number;
    reads: number;
    elapsedMs: number;
  }>,
): StageWireMetrics {
  const firstBody = options.requests[0]?.body;
  const firstShape = _extractWireShape(firstBody);
  const userMessageBytes = Buffer.byteLength(firstShape.firstUserText, "utf8");
  const estimatedTokens = estimateChatPayloadTokens(firstBody);
  const ordinaryEstimatedTokens = estimateChatPayloadTokens(
    options.ordinaryBody,
  );
  const observedInputTokens = options.requests.reduce((total, request) => {
    return total + estimateChatPayloadTokens(request.body);
  }, 0);
  return {
    userMessageBytes,
    addedUserBytesVsOrdinary: userMessageBytes - options.ordinaryUserBytes,
    estimatedTokens,
    estimatedDeltaVsOrdinary: estimatedTokens - ordinaryEstimatedTokens,
    observedInputTokens,
    turns: options.requests.length,
    reads: options.reads,
    elapsedMs: options.elapsedMs,
  };
}

/** Builds a check command that increments `hitLog` outside the workspace. */
function _makeCountedCheckCommand(
  options: Readonly<{ hitLog: string; shouldPass: boolean }>,
): string {
  const exitCode = options.shouldPass ? 0 : 1;
  return `node -e 'require("node:fs").appendFileSync(${JSON.stringify(options.hitLog)},"hit\\n"); process.exit(${exitCode});'`;
}

/** Counts newline-delimited hits logged in `hitLog`. */
async function _countLogLines(hitLog: string): Promise<number> {
  const text = await readFile(hitLog, "utf8").catch(() => {
    return "";
  });
  return text.split("\n").filter((line) => {
    return line.length > 0;
  }).length;
}

/** Builds a minimal valid standard-depth chat handler for drift tests. */
function _createMinimalStandardChatHandler() {
  const exploration = JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser returns null.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [],
  });
  const draft = JSON.stringify({
    version: 1,
    spec: {
      goal: _DEFAULT_GOAL,
      criteria: [{ id: "C1", statement: "Reject Feb 30." }],
      exclusions: ["No timezone parsing."],
    },
    plan: {
      tasks: [
        {
          id: "T1",
          action: "Validate dates.",
          files: ["src/date.ts"],
          links: [
            { criterionId: "C1", manual: { steps: "Test.", expected: "Bad." } },
          ],
        },
      ],
    },
  });
  const readCall = makeReadToolCallFromOptions({
    id: "call_drift_watch_read",
    path: "src/date.ts",
  });
  return createScriptedChatHandler([
    createToolCallStep(readCall),
    createTextReplyStep(exploration),
    createTextReplyStep(draft),
  ]);
}

/** Filters watcher events to any event outside the allowed harness edit. */
async function _findNonHarnessWatchEvents(
  options: Readonly<{
    events: readonly WatchEventRecord[];
    allowedFilePath: string;
    allowedDirPath: string;
    allowedFileName: string;
  }>,
): Promise<WatchEventRecord[]> {
  const canonicalFile = await realpath(options.allowedFilePath);
  const canonicalDir = await realpath(options.allowedDirPath);
  const checked = await Promise.all(
    options.events.map(async (event) => {
      const canonicalTarget = await realpath(event.target).catch(() => {
        return event.target;
      });
      const matchesFile = canonicalTarget === canonicalFile;
      const matchesDir =
        canonicalTarget === canonicalDir &&
        (event.filename === undefined ||
          event.filename === options.allowedFileName);
      return matchesFile || matchesDir ? undefined : event;
    }),
  );
  return checked.filter((item): item is WatchEventRecord => {
    return item !== undefined;
  });
}

/** Builds Stage 1 full-depth chat handler with one approach question. */
function _createOneQuestionFullExploreHandler(callId: string) {
  return createScriptedChatHandler([
    createToolCallStep(
      makeReadToolCallFromOptions({ id: callId, path: "src/date.ts" }),
    ),
    createTextReplyStep(
      JSON.stringify({
        version: 1,
        findings: [
          {
            observation: "Date parser returns null.",
            path: "src/date.ts",
            line: 1,
            excerpt: "return null",
          },
        ],
        questions: [
          {
            id: "Q1",
            kind: "approach",
            prompt: "How should invalid dates be reported?",
            options: [
              { id: "A", label: "Throw", consequences: "Exceptions." },
              { id: "B", label: "Typed error", consequences: "Safe." },
            ],
            recommendedOptionId: "B",
            recommendationReason: "Non-throwing.",
            changeCondition: "Switch if callers throw.",
          },
        ],
      }),
    ),
  ]);
}

/** Runs an M5 baseline fixture and returns its run ID, hit count, and bytes. */
async function _seedRealM5Baseline(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    checksJson: string;
    hitLog: string;
  }>,
): Promise<{
  sourceId: string;
  guardDirs: string[];
  hitsAfterM5: number;
  ledgerPath: string;
  ledgerBytes: Buffer;
}> {
  const m5Run = await options.fixture.runCli({
    args: ["--no-session", "-p", "OK", "--magpie-checks", options.checksJson],
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep("CLAIM_1"),
        createTextReplyStep("CLAIM_2"),
        createTextReplyStep("CLAIM_3"),
      ]),
    },
  });
  expect(m5Run.code).toBe(1);
  const guardDirs = await listGuardRunDirectories(options.fixture.birdHome);
  expect(guardDirs).toHaveLength(1);
  const sourceId = basename(guardDirs[0] ?? "").slice("run-".length);
  const hitsAfterM5 = await _countLogLines(options.hitLog);
  expect(hitsAfterM5).toBeGreaterThanOrEqual(2);
  const ledgerPath = join(
    options.fixture.birdHome,
    "guards",
    `run-${sourceId}`,
    "ledger.jsonl",
  );
  return {
    sourceId,
    guardDirs,
    hitsAfterM5,
    ledgerPath,
    ledgerBytes: await readFile(ledgerPath),
  };
}

/** Asserts identical system message, tools hash, and ordered tool names. */
function _assertWireSchemaParity(
  options: Readonly<{
    actualBody: unknown;
    ordinaryShape: Readonly<{
      systemMessages: Array<Record<string, unknown>>;
      tools: unknown;
    }>;
  }>,
): void {
  const actualShape = _extractWireShape(options.actualBody);
  expect(actualShape.systemMessages).toEqual(
    options.ordinaryShape.systemMessages,
  );
  expect(actualShape.tools).toEqual(options.ordinaryShape.tools);
  expect(_sha256(JSON.stringify(actualShape.tools))).toBe(
    _EXPECTED_TOOLS_SHA256,
  );
  const rawTools = Array.isArray(actualShape.tools)
    ? actualShape.tools.filter(isRecord)
    : [];
  expect(
    rawTools.map((tool) => {
      const fn = tool["function"];
      return isRecord(fn) ? fn["name"] : undefined;
    }),
  ).toEqual([..._EXPECTED_TOOL_NAMES]);
}

/** Runs Stage 2 drafting for wire parity measurement and returns its metrics. */
async function _measureStageTwoWire(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    runId: string;
    ordinaryBody: unknown;
    ordinaryUserBytes: number;
    ordinaryShape: Readonly<{
      systemMessages: Array<Record<string, unknown>>;
      tools: unknown;
    }>;
  }>,
): Promise<StageWireMetrics> {
  const startedAt = Date.now();
  const stage2 = await options.fixture.runCli({
    args: ["--magpie-plan", "--resume", options.runId, "--assume-defaults"],
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep(_buildSafetyStageReplies().draft),
      ]),
    },
  });
  const elapsedMs = Date.now() - startedAt;
  expect(stage2.code, stage2.stderr).toBe(0);
  expect(stage2.chatRequests).toHaveLength(1);
  _assertWireSchemaParity({
    actualBody: stage2.chatRequests[0]?.body,
    ordinaryShape: options.ordinaryShape,
  });
  return _computeStageWireMetrics({
    requests: stage2.chatRequests,
    ordinaryBody: options.ordinaryBody,
    ordinaryUserBytes: options.ordinaryUserBytes,
    reads: 0,
    elapsedMs,
  });
}

/** Asserts invalid citations fail cleanly without workspace or plan writes. */
async function _assertInvalidCitationRejected(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    call: Readonly<CliSseToolCall>;
    finding: Readonly<Record<string, unknown>>;
  }>,
): Promise<void> {
  const result = await options.fixture.runCli({
    args: ["--magpie-plan", "--depth", "standard", "--goal", _DEFAULT_GOAL],
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(options.call),
        createTextReplyStep(
          JSON.stringify({
            version: 1,
            findings: [options.finding],
            questions: [],
          }),
        ),
      ]),
    },
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
}

type SeededM5Baseline = {
  sourceId: string;
  guardDirs: string[];
  hitsAfterM5: number;
  ledgerPath: string;
  ledgerBytes: Buffer;
};

/** Asserts stage 1 consumed M5 baseline exits without mutating evidence. */
async function _assertHistoricalBaselineStageOne(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    stage1: Readonly<RunCliResult>;
    seeded: Readonly<SeededM5Baseline>;
    hitLog: string;
  }>,
): Promise<string> {
  const { fixture, stage1, seeded, hitLog } = options;
  expect(stage1.code, stage1.stderr).toBe(0);
  expect(await _countLogLines(hitLog)).toBe(seeded.hitsAfterM5);
  expect(await listGuardRunDirectories(fixture.birdHome)).toEqual(
    seeded.guardDirs,
  );
  expect((await readFile(seeded.ledgerPath)).equals(seeded.ledgerBytes)).toBe(
    true,
  );
  const payload = JSON.parse(stage1.stdout) as {
    runId: string;
    review: {
      baseline: {
        status: string;
        sourceId: string;
        rows: Array<{ id: string; exitCode: number }>;
      };
    };
  };
  expect(payload.review.baseline.status).toBe("historical");
  expect(payload.review.baseline.sourceId).toBe(seeded.sourceId);
  expect(
    payload.review.baseline.rows.map((row) => {
      return [row.id, row.exitCode];
    }),
  ).toEqual([
    ["dates_green", 0],
    ["dates_red", 1],
  ]);
  expect(stage1.stderr).toContain("dates_green: exit 0");
  expect(stage1.stderr).toContain("dates_red: exit 1");
  return payload.runId;
}

/** Asserts exact Stage 1 and Stage 2 wire metrics against ordinary bounds. */
function _assertMeasuredStageWireMetrics(
  options: Readonly<{
    stage1: Readonly<StageWireMetrics>;
    stage2: Readonly<StageWireMetrics>;
  }>,
): void {
  const { stage1, stage2 } = options;
  expect(stage1.userMessageBytes).toBe(1_213);
  expect(stage1.addedUserBytesVsOrdinary).toBe(1_199);
  expect(stage1.estimatedDeltaVsOrdinary).toBeGreaterThanOrEqual(327);
  expect(stage1.estimatedDeltaVsOrdinary).toBeLessThanOrEqual(329);
  expect(stage1.observedInputTokens).toBeGreaterThan(stage1.estimatedTokens);
  expect(stage1.turns).toBe(2);
  expect(stage1.reads).toBe(1);
  expect(stage1.elapsedMs).toBeGreaterThanOrEqual(0);

  expect(stage2.userMessageBytes).toBe(1_737);
  expect(stage2.addedUserBytesVsOrdinary).toBe(1_723);
  expect(stage2.estimatedDeltaVsOrdinary).toBeGreaterThanOrEqual(478);
  expect(stage2.estimatedDeltaVsOrdinary).toBeLessThanOrEqual(480);
  expect(stage2.observedInputTokens).toBe(stage2.estimatedTokens);
  expect(stage2.turns).toBe(1);
  expect(stage2.reads).toBe(0);
  expect(stage2.elapsedMs).toBeGreaterThanOrEqual(0);
}

describe("magpie --magpie-plan zero-write safety, baseline, and wire parity", () => {
  it.each([
    { label: "Git pipe", isGit: true, usePty: false },
    { label: "Git PTY", isGit: true, usePty: true },
    { label: "plain pipe", isGit: false, usePty: false },
    { label: "plain PTY", isGit: false, usePty: true },
  ])(
    "enforces read-only safety with zero writes, watcher events, checks, monitors, or secret leaks in $label runs",
    async ({ isGit, usePty }) => {
      await _runZeroWriteSafetyScenario({ isGit, usePty });
    },
    90_000,
  );

  it("allows only the deliberate harness edit in a watched PTY drift refusal", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedSafetyWorkspace({ fixture, isGit: true });
    const datePath = join(fixture.project, "src", "date.ts");
    await _sleep(250);
    const watcher = await _startVerifiedFixtureWatcher(fixture.project);
    try {
      const drifted = await fixture.runCli({
        args: ["--magpie-plan", "--depth", "standard", "--goal", _DEFAULT_GOAL],
        timeoutMs: 45_000,
        pty: {
          steps: [
            {
              waitFor: "Approve this spec and plan",
              writeFile: { path: datePath, content: "return 'drift-test'\n" },
              send: "\x1b[B\r",
            },
          ],
        },
        handlers: { chat: _createMinimalStandardChatHandler() },
      });
      await _sleep(100);
      expect(drifted.code).not.toBe(0);
      expect(drifted.stdout).toBe("");
      const events = watcher.getEvents();
      expect(events.length).toBeGreaterThan(0);
      expect(
        await _findNonHarnessWatchEvents({
          events,
          allowedFilePath: datePath,
          allowedDirPath: join(fixture.project, "src"),
          allowedFileName: "date.ts",
        }),
      ).toEqual([]);
    } finally {
      watcher.close();
    }
  }, 60_000);

  it("rejects out-of-range paged and fabricated citations without writing to workspace or plans", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedSafetyWorkspace({ fixture, isGit: false });
    const beforeSnapshot = await _snapshotWorkspace({
      projectDir: fixture.project,
      isGit: false,
    });
    await _assertInvalidCitationRejected({
      fixture,
      call: makeReadToolCallFromOptions({
        id: "call_paged_only",
        path: "src/paged.ts",
        offset: 11,
        limit: 2,
      }),
      finding: {
        observation: "Line 13 was outside the paged read window.",
        path: "src/paged.ts",
        line: 13,
        excerpt: "paged-line-13",
      },
    });
    await _assertInvalidCitationRejected({
      fixture,
      call: makeReadToolCallFromOptions({
        id: "call_date_only",
        path: "src/date.ts",
      }),
      finding: {
        observation: "Fabricated excerpt on read line.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return 'fabricated'",
      },
    });
    expect(
      await _snapshotWorkspace({ projectDir: fixture.project, isGit: false }),
    ).toEqual(beforeSnapshot);
    const planEntries = await readdir(join(fixture.birdHome, "plans")).catch(
      () => {
        return [];
      },
    );
    expect(planEntries).toEqual([]);
  }, 45_000);

  it("makes zero chat requests on extension load failure or unsafe MAGPIE_HOME", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedSafetyWorkspace({ fixture, isGit: true });

    const markerPath = join(fixture.root, "fail-magpie-extension.marker");
    await writeFile(markerPath, "FAIL\n", "utf8");
    const extFailure = await fixture.runCli({
      args: ["--magpie-plan", "--goal", _DEFAULT_GOAL],
      failMagpieReloadMarkerPath: markerPath,
    });
    expect(extFailure.timedOut).toBe(false);
    expect(extFailure.code).not.toBe(0);
    expect(extFailure.stdout).toBe("");
    expect(extFailure.chatRequests).toHaveLength(0);

    const unsafeHomes = [
      join(fixture.project, "nested-magpie-home"),
      join(fixture.project, ".git", "magpie-home"),
    ];
    await unsafeHomes.reduce<Promise<void>>(async (chain, unsafeHome) => {
      await chain;
      const refused = await fixture.runCli({
        args: ["--magpie-plan", "--goal", _DEFAULT_GOAL],
        env: { MAGPIE_HOME: unsafeHome },
      });
      expect(refused.timedOut).toBe(false);
      expect(refused.code).not.toBe(0);
      expect(refused.stdout).toBe("");
      expect(refused.requests).toHaveLength(0);
      expect(refused.chatRequests).toHaveLength(0);
      await expect(stat(unsafeHome)).rejects.toMatchObject({ code: "ENOENT" });
    }, Promise.resolve());
  }, 45_000);

  it("consumes real M5 baseline history without re-running checks and refuses mutated ledgers between stages", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await mkdir(join(fixture.project, "src"), { recursive: true });
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return null\n",
      "utf8",
    );
    const hitLog = join(fixture.root, "m5-check-hits.log");
    const checksJson = JSON.stringify([
      {
        id: "dates_green",
        command: _makeCountedCheckCommand({ hitLog, shouldPass: true }),
      },
      {
        id: "dates_red",
        command: _makeCountedCheckCommand({ hitLog, shouldPass: false }),
      },
    ]);
    const seeded = await _seedRealM5Baseline({ fixture, checksJson, hitLog });
    const stage1 = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        _DEFAULT_GOAL,
        "--depth",
        "full",
        "--magpie-checks",
        checksJson,
        "--baseline-run",
        seeded.sourceId,
      ],
      handlers: { chat: _createOneQuestionFullExploreHandler("call_m5_read") },
    });
    const runId = await _assertHistoricalBaselineStageOne({
      fixture,
      stage1,
      seeded,
      hitLog,
    });
    await writeFile(
      seeded.ledgerPath,
      `${seeded.ledgerBytes.toString("utf8")}\n`,
      "utf8",
    );
    const mutated = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId, "--assume-defaults"],
      handlers: { chat: createScriptedChatHandler([]) },
    });
    expect(mutated.code).not.toBe(0);
    expect(mutated.stdout).toBe("");
    expect(mutated.chatRequests).toHaveLength(0);
    expect(await _countLogLines(hitLog)).toBe(seeded.hitsAfterM5);
    await expect(
      stat(join(fixture.birdHome, "plans", runId, "draft.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("preserves exact ordinary system prompt and ordered tools schemas on both planning stages and records stage wire metrics", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await mkdir(join(fixture.project, "src"), { recursive: true });
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return null\n",
      "utf8",
    );
    const ordinary = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });
    expect(ordinary.code, ordinary.stderr).toBe(0);
    const ordinaryBody = ordinary.chatRequests[0]?.body;
    const ordinaryShape = _extractWireShape(ordinaryBody);
    const ordinaryUserBytes = Buffer.byteLength(
      ordinaryShape.firstUserText,
      "utf8",
    );
    expect(ordinaryUserBytes).toBe(14);

    const stage1StartedAt = Date.now();
    const stage1 = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        _DEFAULT_GOAL,
        "--depth",
        "full",
        "--magpie-checks",
        '[{"id":"dates","command":"pnpm test dates"}]',
      ],
      handlers: {
        chat: _createOneQuestionFullExploreHandler("call_wire_read"),
      },
    });
    const stage1ElapsedMs = Date.now() - stage1StartedAt;
    expect(stage1.code, stage1.stderr).toBe(0);
    expect(stage1.chatRequests).toHaveLength(2);
    _assertWireSchemaParity({
      actualBody: stage1.chatRequests[0]?.body,
      ordinaryShape,
    });
    const stage1Metrics = _computeStageWireMetrics({
      requests: stage1.chatRequests,
      ordinaryBody,
      ordinaryUserBytes,
      reads: 1,
      elapsedMs: stage1ElapsedMs,
    });
    const runId = (JSON.parse(stage1.stdout) as { runId: string }).runId;
    const stage2Metrics = await _measureStageTwoWire({
      fixture,
      runId,
      ordinaryBody,
      ordinaryUserBytes,
      ordinaryShape,
    });
    _assertMeasuredStageWireMetrics({
      stage1: stage1Metrics,
      stage2: stage2Metrics,
    });
  }, 60_000);
});
