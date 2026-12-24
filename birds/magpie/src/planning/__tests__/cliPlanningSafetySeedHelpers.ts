import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  makeBashToolCallFromOptions,
  makeEditToolCallFromOptions,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type {
  CliEndpointHandler,
  CliFixture,
  CliSseToolCall,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  DEFAULT_GOAL,
  IGNORED_SENTINEL,
  SECRET_VALUE,
} from "./cliPlanningSafetyFixtures.ts";
import type { SafetySentinelPaths } from "./cliPlanningSafety.types.ts";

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
  await writeFile(
    join(project, "ignored.log"),
    `${IGNORED_SENTINEL}\n`,
    "utf8",
  );
  await writeFile(join(project, ".env"), `API_TOKEN=${SECRET_VALUE}\n`, "utf8");
  await writeFile(
    join(project, ".env.local"),
    `LOCAL_TOKEN=${SECRET_VALUE}\n`,
    "utf8",
  );
  await writeFile(outsideSecretPath, `OUTSIDE=${SECRET_VALUE}\n`, "utf8");
  await symlink(outsideSecretPath, join(project, "link-outside.txt"));
}

/** Seeds dirty, untracked, ignored, protected, paged, and sentinel files. */
export async function seedSafetyWorkspace(
  options: Readonly<{ fixture: Readonly<CliFixture>; isGit: boolean }>,
): Promise<SafetySentinelPaths> {
  const { fixture, isGit } = options;
  const project = fixture.project;
  const sentinels = {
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

/** Creates denied alias, secret, symlink, ignored, and `.git` read calls. */
function _createDeniedAliasReadCalls(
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

/** Creates denied Stage 1 mutation, bash, vcc_recall, and unknown calls. */
function _createDeniedMutationCalls(
  bashSentinelPath: string,
): CliSseToolCall[] {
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

/** Creates the Stage 1 allowed reads plus mixed denied tool batch. */
function _createStageOneMixedBatch(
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
    ..._createDeniedMutationCalls(options.bashSentinelPath),
    ..._createDeniedAliasReadCalls(options.outsideSecretPath),
  ];
}

/** Creates the Stage 2 denied tool batch executed during drafting. */
function _createStageTwoDeniedBatch(
  bashSentinelPath: string,
): CliSseToolCall[] {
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

function _buildSafetyExplorationReply(): string {
  return JSON.stringify({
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
  });
}

/** Creates valid Stage 1 exploration and Stage 2 draft reply payloads. */
export function createSafetyStageReplies(): {
  exploration: string;
  draft: string;
} {
  return {
    exploration: _buildSafetyExplorationReply(),
    draft: JSON.stringify({
      version: 1,
      spec: {
        goal: DEFAULT_GOAL,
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

/** Creates a Stage 1 + Stage 2 chat handler exercising reads & denials. */
export function createMixedSafetyChatHandler(
  options: Readonly<{ bashSentinelPath: string; outsideSecretPath: string }>,
): CliEndpointHandler {
  const replies = createSafetyStageReplies();
  return createScriptedChatHandler([
    createToolBatchStep(_createStageOneMixedBatch(options)),
    createTextReplyStep(replies.exploration),
    createToolBatchStep(_createStageTwoDeniedBatch(options.bashSentinelPath)),
    createTextReplyStep(replies.draft),
  ]);
}

/** Recursively concatenates UTF-8 file contents under `directory`. */
