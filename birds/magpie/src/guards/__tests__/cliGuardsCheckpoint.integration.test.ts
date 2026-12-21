import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  parseJsonLines,
  readPersistedSessionRecords,
} from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { GUARD_OBSERVATION_ENTRY_TYPE } from "../repetition/createObservations/createObservations.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  isRecord,
  listGuardRunDirectories,
  makeEditToolCallFromOptions,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
  readCheckpointManifest,
  readToolResultText,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const _execFileAsync = promisify(execFile);
const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Runs a git command inside `cwd` for disposable repository test setup. */
async function _runGit(cwd: string, args: readonly string[]): Promise<string> {
  const result = await _execFileAsync("git", [...args], {
    cwd,
    env: {
      PATH: process.env["PATH"],
      LC_ALL: "C",
      LANG: "C",
      GIT_AUTHOR_NAME: "Magpie Test",
      GIT_AUTHOR_EMAIL: "magpie@example.test",
      GIT_COMMITTER_NAME: "Magpie Test",
      GIT_COMMITTER_EMAIL: "magpie@example.test",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  return result.stdout.trim();
}

/** Seeds a Git repo with dirty tracked bytes and an untracked file. */
async function _seedDirtyGitProject(
  projectDir: string,
): Promise<{ headBefore: string; indexBefore: Buffer }> {
  await _runGit(projectDir, ["init"]);
  await writeFile(join(projectDir, "tracked.txt"), "COMMITTED_BYTES\n", "utf8");
  await _runGit(projectDir, ["add", "tracked.txt"]);
  await _runGit(projectDir, ["commit", "-m", "initial"]);
  await writeFile(
    join(projectDir, "tracked.txt"),
    "DIRTY_WORKING_BYTES\n",
    "utf8",
  );
  await writeFile(
    join(projectDir, "untracked.txt"),
    "UNTRACKED_WORKING_BYTES\n",
    "utf8",
  );
  const headBefore = await _runGit(projectDir, ["rev-parse", "HEAD"]);
  const indexBefore = await readFile(join(projectDir, ".git", "index"));
  return { headBefore, indexBefore };
}

/** Asserts private checkpoint permissions and preserved original bytes. */
async function _assertPrivateCheckpointContents(
  options: Readonly<{
    birdHome: string;
    expectedMode: "git" | "plain";
    expectedFiles: Readonly<Record<string, string>>;
  }>,
): Promise<void> {
  const runDirs = await listGuardRunDirectories(options.birdHome);
  expect(runDirs).toHaveLength(1);
  const runDir = runDirs[0] ?? "";
  expect((await stat(join(options.birdHome, "guards"))).mode & 0o777).toBe(
    0o700,
  );
  expect((await stat(runDir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(runDir, "manifest.json"))).mode & 0o777).toBe(0o600);
  const manifest = await readCheckpointManifest(runDir);
  expect(manifest.sourceMode).toBe(options.expectedMode);
  await Promise.all(
    Object.entries(options.expectedFiles).map(async ([relPath, expected]) => {
      const entry = manifest.entries.find((item) => {
        return item.path === relPath;
      });
      expect(entry?.status).toBe("present");
      if (entry?.status === "present") {
        const blobPath = join(runDir, "files", entry.id);
        expect((await stat(blobPath)).mode & 0o777).toBe(0o600);
        expect(await readFile(blobPath, "utf8")).toBe(expected);
      }
    }),
  );
}

/** Builds the 5-turn script for rewrite, unread-edit, and read-then-edit. */
function _buildObservationSteps(): ScriptedChatStep[] {
  return [
    createToolCallStep(
      makeWriteToolCallFromOptions({
        id: "call_obs_rewrite",
        path: "existing.txt",
        content: "OVERWRITTEN\n",
      }),
    ),
    createToolCallStep(
      makeEditToolCallFromOptions({
        id: "call_obs_unread",
        path: "unread.txt",
        oldText: "U_BEFORE",
        newText: "U_AFTER",
      }),
    ),
    createToolCallStep(
      makeReadToolCallFromOptions({
        id: "call_obs_read",
        path: "read-first.txt",
      }),
    ),
    createToolCallStep(
      makeEditToolCallFromOptions({
        id: "call_obs_read_edit",
        path: "read-first.txt",
        oldText: "R_BEFORE",
        newText: "R_AFTER",
      }),
    ),
    createTextReplyStep("OBSERVATIONS_DONE"),
  ];
}

/** Builds the 3-turn script editing tracked.txt and writing created.txt. */
function _buildDirtyCheckpointSteps(): ScriptedChatStep[] {
  return [
    createToolCallStep(
      makeEditToolCallFromOptions({
        id: "call_edit_dirty",
        path: "tracked.txt",
        oldText: "DIRTY_WORKING_BYTES",
        newText: "AGENT_EDITED_BYTES",
      }),
    ),
    createToolCallStep(
      makeWriteToolCallFromOptions({
        id: "call_write_new",
        path: "created.txt",
        content: "CREATED_BY_AGENT\n",
      }),
    ),
    createTextReplyStep("CHECKPOINT_COMPLETE"),
  ];
}

/** Asserts persisted metadata-only observation entries and clean payloads. */
async function _assertObservationEvidence(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    chatRequests: ReadonlyArray<Readonly<{ body: unknown }>>;
  }>,
): Promise<void> {
  const persisted = await readPersistedSessionRecords(options.fixture);
  const guardEntries = persisted.filter((entry) => {
    return (
      entry["type"] === "custom" &&
      entry["customType"] === GUARD_OBSERVATION_ENTRY_TYPE
    );
  });
  expect(
    guardEntries.map((entry) => {
      return entry["data"];
    }),
  ).toEqual([
    { kind: "rewrite", count: 1 },
    { kind: "unread-edit", count: 1 },
  ]);
  guardEntries.forEach((entry) => {
    const data = entry["data"];
    expect(isRecord(data)).toBe(true);
    if (isRecord(data)) {
      expect(Object.keys(data).sort()).toEqual(["count", "kind"]);
    }
  });
  options.chatRequests.slice(1).forEach((chatRequest) => {
    const serialized = JSON.stringify(chatRequest.body);
    expect(serialized).not.toContain(GUARD_OBSERVATION_ENTRY_TYPE);
    expect(serialized).not.toContain("unread-edit");
  });
}

describe("Magpie real-CLI checkpoint retention and edit observations", () => {
  it("blocks a marker write when checkpoint capture fails on broken Git metadata", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(
      join(fixture.project, ".git"),
      "gitdir: ./missing-admin-dir\n",
      "utf8",
    );
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Write marker despite broken Git metadata.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeWriteToolCallFromOptions({
              id: "call_capture_fail_marker",
              path: "marker.txt",
              content: "must-not-write\n",
            }),
          ),
          createTextReplyStep("CAPTURE_FAILED_HANDLED"),
        ]),
      },
    });

    expect(result.code, result.stderr).toBe(0);
    await expect(
      stat(join(fixture.project, "marker.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const blockedEnd = findToolExecutionEnd({
      events: parseJsonLines(result.stdout),
      toolCallId: "call_capture_fail_marker",
    });
    expect(blockedEnd).toMatchObject({ isError: true });
    expect(readToolResultText(blockedEnd)).toContain(
      "failed to capture workspace checkpoint",
    );
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual([]);
  }, 30_000);

  it("retains private dirty and untracked bytes after exit with unchanged Git state", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const { headBefore, indexBefore } = await _seedDirtyGitProject(
      fixture.project,
    );
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Edit tracked.txt and create new.txt.\n",
      handlers: {
        chat: createScriptedChatHandler(_buildDirtyCheckpointSteps()),
      },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(await readFile(join(fixture.project, "tracked.txt"), "utf8")).toBe(
      "AGENT_EDITED_BYTES\n",
    );
    expect(await _runGit(fixture.project, ["rev-parse", "HEAD"])).toBe(
      headBefore,
    );
    expect(await readFile(join(fixture.project, ".git", "index"))).toEqual(
      indexBefore,
    );
    await _assertPrivateCheckpointContents({
      birdHome: fixture.birdHome,
      expectedMode: "git",
      expectedFiles: {
        "tracked.txt": "DIRTY_WORKING_BYTES\n",
        "untracked.txt": "UNTRACKED_WORKING_BYTES\n",
      },
    });
  }, 30_000);

  it("logs metadata-only rewrite and unread-edit observations, suppresses after prior read, and leaves next payloads unchanged", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await Promise.all([
      writeFile(join(fixture.project, "existing.txt"), "ORIG\n", "utf8"),
      writeFile(join(fixture.project, "unread.txt"), "U_BEFORE\n", "utf8"),
      writeFile(join(fixture.project, "read-first.txt"), "R_BEFORE\n", "utf8"),
    ]);

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print"],
      input:
        "Overwrite existing, edit unread, then read and edit read-first.\n",
      handlers: { chat: createScriptedChatHandler(_buildObservationSteps()) },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(5);
    expect(await readFile(join(fixture.project, "existing.txt"), "utf8")).toBe(
      "OVERWRITTEN\n",
    );
    expect(await readFile(join(fixture.project, "unread.txt"), "utf8")).toBe(
      "U_AFTER\n",
    );
    expect(
      await readFile(join(fixture.project, "read-first.txt"), "utf8"),
    ).toBe("R_AFTER\n");
    await _assertObservationEvidence({
      fixture,
      chatRequests: result.chatRequests,
    });
    await _assertPrivateCheckpointContents({
      birdHome: fixture.birdHome,
      expectedMode: "plain",
      expectedFiles: { "existing.txt": "ORIG\n" },
    });
  }, 30_000);
});
