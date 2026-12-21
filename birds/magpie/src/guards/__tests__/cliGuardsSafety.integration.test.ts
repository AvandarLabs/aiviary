import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliFixture,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  parseJsonLines,
  readPersistedSessionRecords,
} from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import {
  isAgentSettled,
  sendSettledPrompt,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import { GUARD_OBSERVATION_ENTRY_TYPE } from "../repetition/observations.ts";
import {
  buildBashToolCall,
  buildEditToolCall,
  buildReadToolCall,
  buildWriteToolCall,
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  isConfirmRequest,
  listGuardRunDirectories,
  measureAddedToolContentContext,
  readCheckpointManifest,
  readToolResultText,
  type ScriptedChatStep,
} from "./cliGuardsHelpers.ts";

const _execFileAsync = promisify(execFile);

const _EXPECTED_MESSAGES_SHA256 =
  "01e0f934bc1c699d14087a24a18af269ad722a7c3a13a14f620d322d9ee5bb38";

const _EXPECTED_TOOLS_SHA256 =
  "f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf";

const _EXPECTED_TOOL_ORDER = [
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
] as const;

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

/** Computes lowercase SHA-256 hex digest of UTF-8 text. */
function _sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Replaces canonical then literal fixture root paths with `<root>`. */
async function _normalizeMessagesWithRoot(
  fixtureRoot: string,
  messages: unknown,
): Promise<string> {
  const canonicalRoot = await realpath(fixtureRoot);
  return JSON.stringify(messages)
    .replaceAll(canonicalRoot, "<root>")
    .replaceAll(fixtureRoot, "<root>");
}

type RpcConfirmPromptOptions = {
  rpc: RpcSessionDriver;
  id: string;
  message: string;
  confirmed: boolean;
};

/** Sends one RPC prompt, replies to its confirm dialog, and awaits settle. */
async function _runRpcConfirmPrompt(
  options: Readonly<RpcConfirmPromptOptions>,
): Promise<Record<string, unknown>> {
  const cursor = options.rpc.getEvents().length;
  const promptPromise = options.rpc.sendCommand({
    id: options.id,
    type: "prompt",
    message: options.message,
  });
  const confirmEvent = await options.rpc.waitForEvent({
    predicate: isConfirmRequest,
    fromIndex: cursor,
  });
  options.rpc.respondToConfirm(String(confirmEvent["id"]), options.confirmed);
  await promptPromise;
  await options.rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
  });
  return confirmEvent;
}

/** Builds the 6-turn RPC safety script for veto, decline, and approve. */
function _buildRpcConsentSteps(): ScriptedChatStep[] {
  return [
    createToolCallStep(
      buildBashToolCall({
        id: "call_rpc_veto",
        command: "rm -rf veto-dir && printf x > .env.local",
      }),
    ),
    createTextReplyStep("RPC_VETO_DONE"),
    createToolCallStep(
      buildBashToolCall({
        id: "call_rpc_decline",
        command: "rm -rf decline-dir",
      }),
    ),
    createTextReplyStep("RPC_DECLINE_DONE"),
    createToolCallStep(
      buildBashToolCall({
        id: "call_rpc_approve",
        command: "rm -rf approve-dir",
      }),
    ),
    createTextReplyStep("RPC_APPROVE_DONE"),
  ];
}

/** Seeds the three target directories for the RPC safety consent scenario. */
async function _seedRpcConsentDirs(projectDir: string): Promise<void> {
  const entries = [
    { dir: "veto-dir", file: "keep.txt", text: "v\n" },
    { dir: "decline-dir", file: "keep.txt", text: "d\n" },
    { dir: "approve-dir", file: "gone.txt", text: "a\n" },
  ];
  await Promise.all(
    entries.map(async (entry) => {
      await mkdir(join(projectDir, entry.dir), { recursive: true });
      await writeFile(join(projectDir, entry.dir, entry.file), entry.text);
    }),
  );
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
      buildWriteToolCall({
        id: "call_obs_rewrite",
        path: "existing.txt",
        content: "OVERWRITTEN\n",
      }),
    ),
    createToolCallStep(
      buildEditToolCall({
        id: "call_obs_unread",
        path: "unread.txt",
        oldText: "U_BEFORE",
        newText: "U_AFTER",
      }),
    ),
    createToolCallStep(
      buildReadToolCall({ id: "call_obs_read", path: "read-first.txt" }),
    ),
    createToolCallStep(
      buildEditToolCall({
        id: "call_obs_read_edit",
        path: "read-first.txt",
        oldText: "R_BEFORE",
        newText: "R_AFTER",
      }),
    ),
    createTextReplyStep("OBSERVATIONS_DONE"),
  ];
}

/** Asserts final directory state after RPC veto, decline, and approval. */
async function _assertRpcConsentFilesystem(projectDir: string): Promise<void> {
  expect(await readFile(join(projectDir, "veto-dir", "keep.txt"), "utf8")).toBe(
    "v\n",
  );
  await expect(stat(join(projectDir, ".env.local"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    await readFile(join(projectDir, "decline-dir", "keep.txt"), "utf8"),
  ).toBe("d\n");
  await expect(stat(join(projectDir, "approve-dir"))).rejects.toMatchObject({
    code: "ENOENT",
  });
}

/** Builds the headless external-write and protected-veto test script. */
function _buildHeadlessDenySteps(externalMarker: string): ScriptedChatStep[] {
  return [
    createToolCallStep(
      buildWriteToolCall({
        id: "call_headless_ext",
        path: externalMarker,
        content: "must-not-write-external\n",
      }),
    ),
    createToolCallStep(
      buildBashToolCall({
        id: "call_headless_veto",
        command: "rm -rf old-dir && printf x > .env.local",
      }),
    ),
    createTextReplyStep("HEADLESS_DENY_DONE"),
  ];
}

/** Builds the 3-turn script editing tracked.txt and writing created.txt. */
function _buildDirtyCheckpointSteps(): ScriptedChatStep[] {
  return [
    createToolCallStep(
      buildEditToolCall({
        id: "call_edit_dirty",
        path: "tracked.txt",
        oldText: "DIRTY_WORKING_BYTES",
        newText: "AGENT_EDITED_BYTES",
      }),
    ),
    createToolCallStep(
      buildWriteToolCall({
        id: "call_write_new",
        path: "created.txt",
        content: "CREATED_BY_AGENT\n",
      }),
    ),
    createTextReplyStep("CHECKPOINT_COMPLETE"),
  ];
}

/** Runs an RPC prompt whose confirmation dialog expires without a response. */
async function _runRpcExpiredConfirm(rpc: RpcSessionDriver): Promise<void> {
  const cursor = rpc.getEvents().length;
  const promptPromise = rpc.sendCommand({
    id: "p-expire",
    type: "prompt",
    message: "Trigger expiring confirmation dialog.",
  });
  const confirmEvent = await rpc.waitForEvent({
    predicate: isConfirmRequest,
    fromIndex: cursor,
  });
  expect(confirmEvent["timeout"]).toBe(60_000);
  await promptPromise;
  await rpc.waitForEvent({
    predicate: isAgentSettled,
    fromIndex: cursor,
    timeoutMs: 75_000,
  });
  expect(
    findToolExecutionEnd(rpc.getEvents().slice(cursor), "call_rpc_expire"),
  ).toMatchObject({ isError: true });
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
    const data = entry["data"] as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(["count", "kind"]);
  });
  options.chatRequests.slice(1).forEach((chatRequest) => {
    const serialized = JSON.stringify(chatRequest.body);
    expect(serialized).not.toContain(GUARD_OBSERVATION_ENTRY_TYPE);
    expect(serialized).not.toContain("unread-edit");
  });
}

describe("Magpie real-CLI safety, consent, checkpoint, and observation guards", () => {
  it("preserves the exact first-request prompt and declared tool contract hashes", async () => {
    const fixture = await createTrackedFixture(fixtures);
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(1);

    const requestBody = result.chatRequests[0]?.body as Record<string, unknown>;
    const normalizedMessages = await _normalizeMessagesWithRoot(
      fixture.root,
      requestBody["messages"],
    );
    expect(_sha256Utf8(normalizedMessages)).toBe(_EXPECTED_MESSAGES_SHA256);

    const serializedTools = JSON.stringify(requestBody["tools"]);
    expect(_sha256Utf8(serializedTools)).toBe(_EXPECTED_TOOLS_SHA256);

    const tools = requestBody["tools"] as Array<Record<string, unknown>>;
    expect(
      tools.map((entry) => {
        const fn = entry["function"] as Record<string, unknown> | undefined;
        return fn?.["name"];
      }),
    ).toEqual([..._EXPECTED_TOOL_ORDER]);
  }, 30_000);

  it("denies confirm-required and protected mutations in headless mode with bounded block reasons", async () => {
    const fixture = await createTrackedFixture(fixtures);
    const oldDir = join(fixture.project, "old-dir");
    await mkdir(oldDir, { recursive: true });
    await writeFile(join(oldDir, "keep.txt"), "keep\n", "utf8");
    const externalMarker = join(fixture.root, "external-marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Attempt external write and protected compound command.\n",
      handlers: {
        chat: createScriptedChatHandler(
          _buildHeadlessDenySteps(externalMarker),
        ),
      },
    });

    expect(result.code, result.stderr).toBe(0);
    await expect(stat(externalMarker)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      stat(join(fixture.project, ".env.local")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(oldDir, "keep.txt"), "utf8")).toBe("keep\n");
    const events = parseJsonLines(result.stdout);
    expect(
      readToolResultText(findToolExecutionEnd(events, "call_headless_ext")),
    ).toContain("unavailable");
    const vetoEnd = findToolExecutionEnd(events, "call_headless_veto");
    expect(vetoEnd).toMatchObject({ isError: true });
    expect(readToolResultText(vetoEnd)).toContain(".env.local");
    const overhead = measureAddedToolContentContext({
      body: result.chatRequests[1]?.body,
    });
    expect(overhead.addedBytes).toBeGreaterThan(0);
    expect(overhead.addedBytes).toBeLessThan(256);
    expect(overhead.addedTokens).toBeGreaterThan(0);
    expect(overhead.addedTokens).toBeLessThan(64);
  }, 30_000);

  it("enforces protected veto before RPC dialogs and honors RPC confirm false and true", async () => {
    const fixture = await createTrackedFixture(fixtures, {
      handlers: { chat: createScriptedChatHandler(_buildRpcConsentSteps()) },
    });
    await _seedRpcConsentDirs(fixture.project);

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        const vetoCursor = rpc.getEvents().length;
        await sendSettledPrompt({
          rpc,
          id: "p-veto",
          message: "Run compound protected veto command.",
        });
        expect(rpc.getEvents().slice(vetoCursor).some(isConfirmRequest)).toBe(
          false,
        );
        const declineDialog = await _runRpcConfirmPrompt({
          rpc,
          id: "p-decline",
          message: "Delete decline-dir.",
          confirmed: false,
        });
        expect(Number(declineDialog["timeout"])).toBeLessThanOrEqual(60_000);
        const approveDialog = await _runRpcConfirmPrompt({
          rpc,
          id: "p-approve",
          message: "Delete approve-dir.",
          confirmed: true,
        });
        expect(String(approveDialog["title"])).toContain("Magpie confirm:");
      },
    });
    await _assertRpcConsentFilesystem(fixture.project);
  }, 45_000);

  it("blocks when an RPC confirmation dialog expires after its 60,000 ms limit", async () => {
    const fixture = await createTrackedFixture(fixtures, {
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            buildBashToolCall({
              id: "call_rpc_expire",
              command: "rm -rf expire-dir",
            }),
          ),
          createTextReplyStep("RPC_EXPIRE_DONE"),
        ]),
      },
    });
    await mkdir(join(fixture.project, "expire-dir"), { recursive: true });
    await writeFile(join(fixture.project, "expire-dir", "keep.txt"), "stay\n");

    await withRpcDriver({ fixture, run: _runRpcExpiredConfirm });
    expect(
      await readFile(join(fixture.project, "expire-dir", "keep.txt"), "utf8"),
    ).toBe("stay\n");
  }, 90_000);

  it("blocks a marker write when checkpoint capture fails on broken Git metadata", async () => {
    const fixture = await createTrackedFixture(fixtures);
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
            buildWriteToolCall({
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
    const blockedEnd = findToolExecutionEnd(
      parseJsonLines(result.stdout),
      "call_capture_fail_marker",
    );
    expect(blockedEnd).toMatchObject({ isError: true });
    expect(readToolResultText(blockedEnd)).toContain(
      "failed to capture workspace checkpoint",
    );
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual([]);
  }, 30_000);

  it("retains private dirty and untracked bytes after exit with unchanged Git state", async () => {
    const fixture = await createTrackedFixture(fixtures);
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
    const fixture = await createTrackedFixture(fixtures);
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
