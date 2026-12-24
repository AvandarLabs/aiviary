import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect } from "vitest";
import {
  createTrackedFixture,
  isRecord,
  listGuardRunDirectories,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type {
  CliFixture,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  createMixedSafetyChatHandler,
  seedSafetyWorkspace,
} from "./cliPlanningSafetySeedHelpers.ts";
import {
  DEFAULT_GOAL,
  IGNORED_SENTINEL,
  SECRET_VALUE,
  safetyFixtures,
} from "./cliPlanningSafetyFixtures.ts";
import type {
  AssertSideEffectsOptions,
  SafetySentinelPaths,
} from "./cliPlanningSafety.types.ts";
import {
  sleep,
  snapshotWorkspace,
  startVerifiedFixtureWatcher,
} from "./cliPlanningSafetyWatchHelpers/cliPlanningSafetyWatchHelpers.ts";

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
export function readChatMessageText(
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
        readChatMessageText(message),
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

/** Asserts zero secret leaks, sentinels, guard runs, or shell spawns. */
async function _assertZeroSideEffectsAndNoSecretLeak(
  options: Readonly<AssertSideEffectsOptions>,
): Promise<void> {
  const { fixture, result, sentinels, isGit } = options;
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
  const privateText = await _readAllTextUnder(fixture.birdHome);
  expect(chatWireText).not.toContain(SECRET_VALUE);
  expect(chatWireText).not.toContain(sentinels.checkSentinelPath);
  expect(result.stdout).not.toContain(SECRET_VALUE);
  expect(result.stderr).not.toContain(SECRET_VALUE);
  expect(privateText).not.toContain(SECRET_VALUE);
  if (isGit) {
    expect(chatWireText).not.toContain(IGNORED_SENTINEL);
    expect(result.stdout).not.toContain(IGNORED_SENTINEL);
    expect(result.stderr).not.toContain(IGNORED_SENTINEL);
    expect(privateText).not.toContain(IGNORED_SENTINEL);
  }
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
  options: Readonly<{
    result: Readonly<RunCliResult>;
    isGit: boolean;
    usePty: boolean;
  }>,
): void {
  const { result, isGit, usePty } = options;
  expect(result.timedOut).toBe(false);
  expect(result.code, result.stderr).toBe(0);
  expect(result.chatRequests).toHaveLength(4);
  const stageOneBlockedIds = isGit
    ? [..._STAGE1_BLOCKED_IDS, "call_s1_read_ignored"]
    : [..._STAGE1_BLOCKED_IDS];
  _assertDeniedCallsBlocked({
    body: result.chatRequests[1]?.body,
    blockedIds: stageOneBlockedIds,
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
  const pty = usePty
    ? { steps: [{ waitFor: "Approve this spec and plan", send: "\x1b[B\r" }] }
    : undefined;
  return fixture.runCli({
    args: [
      "--magpie-plan",
      "--depth",
      "standard",
      "--goal",
      DEFAULT_GOAL,
      "--magpie-checks",
      _buildMutatingCheckJson(sentinels.checkSentinelPath),
    ],
    pty,
    timeoutMs: 60_000,
    handlers: {
      chat: createMixedSafetyChatHandler({
        bashSentinelPath: sentinels.bashSentinelPath,
        outsideSecretPath: sentinels.outsideSecretPath,
      }),
    },
  });
}

/** Runs the full zero-write matrix scenario in pipe or PTY mode. */
export async function runZeroWriteSafetyScenario(
  options: Readonly<{ isGit: boolean; usePty: boolean }>,
): Promise<void> {
  const fixture = await createTrackedFixture({ tracked: safetyFixtures });
  const sentinels = await seedSafetyWorkspace({
    fixture,
    isGit: options.isGit,
  });
  await sleep(250);
  const beforeSnapshot = await snapshotWorkspace({
    projectDir: fixture.project,
    isGit: options.isGit,
  });
  const watcher = await startVerifiedFixtureWatcher(fixture.project);
  try {
    const result = await _executeSafetyCliRun({
      fixture,
      sentinels,
      usePty: options.usePty,
    });
    await sleep(100);
    _assertSafetyRunResult({
      result,
      isGit: options.isGit,
      usePty: options.usePty,
    });
    expect(watcher.getEvents()).toEqual([]);
    expect(
      await snapshotWorkspace({
        projectDir: fixture.project,
        isGit: options.isGit,
      }),
    ).toEqual(beforeSnapshot);
    await _assertZeroSideEffectsAndNoSecretLeak({
      fixture,
      result,
      sentinels,
      isGit: options.isGit,
    });
  } finally {
    watcher.close();
  }
}

/** Extracts `{ systemMessages, firstUserText, tools }` from a chat body. */
