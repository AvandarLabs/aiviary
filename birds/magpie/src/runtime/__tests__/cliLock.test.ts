import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../session/status.ts";
import { MAGPIE_MAIN_PATH, createCliFixture } from "./cliFixture.ts";
import type { CliFixture, CliServerHandlers } from "./cliFixture.ts";
import {
  OBSERVED_MODEL_ID,
  WRONG_BUILD_DIGEST,
  createObservedTagRow,
  createObservedTagsPayload,
  createSyntheticPsPayload,
} from "./observations.ts";

const fixtures: CliFixture[] = [];

type RpcSessionDriver = {
  sendCommand: (
    command: Readonly<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>;
  waitForStatus: (
    options: Readonly<{
      predicate: (text: string | undefined) => boolean;
      fromIndex?: number;
      timeoutMs?: number;
    }>,
  ) => Promise<string | undefined>;
  getStatusHistory: () => Array<string | undefined>;
  getAllStdoutLines: () => string[];
  getStderr: () => string;
  isAlive: () => boolean;
  close: () => Promise<{ code: number | null; stderr: string }>;
};

async function _buildFixture(
  options: Readonly<{
    initialResident?: "warm" | "cold";
    handlers?: Readonly<CliServerHandlers>;
  }> = {},
): Promise<CliFixture> {
  const fixture = await createCliFixture({
    initialResident: options.initialResident ?? "warm",
    handlers: options.handlers,
  });
  fixtures.push(fixture);
  return fixture;
}

function _encodeSessionCwd(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]/, "");
  return `--${stripped.replace(/[/\\:]/g, "-")}--`;
}

function _parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((line) => {
      return line.trim() !== "";
    })
    .map((line) => {
      return JSON.parse(line) as Record<string, unknown>;
    });
}

type BuildToolCallSseBodyOptions = {
  toolCallId: string;
  toolName: string;
  argumentsJson: string;
  promptTokens: number;
};

function _buildToolCallSseBody(
  options: Readonly<BuildToolCallSseBodyOptions>,
): string {
  const baseChunk = {
    id: "chatcmpl-tool-turn",
    object: "chat.completion.chunk",
    created: 0,
    model: OBSERVED_MODEL_ID,
  };
  const toolCall = {
    index: 0,
    id: options.toolCallId,
    type: "function",
    function: { name: options.toolName, arguments: options.argumentsJson },
  };
  const firstFrame = {
    ...baseChunk,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", tool_calls: [toolCall] },
        finish_reason: null,
      },
    ],
  };
  const finalFrame = {
    ...baseChunk,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: {
      prompt_tokens: options.promptTokens,
      completion_tokens: 12,
      total_tokens: options.promptTokens + 12,
    },
  };
  return `data: ${JSON.stringify(firstFrame)}\n\ndata: ${JSON.stringify(finalFrame)}\n\ndata: [DONE]\n\n`;
}

function _estimateBodyPromptTokens(body: unknown): number {
  const record =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  const serialized = JSON.stringify({
    messages: record["messages"],
    tools: record["tools"],
  });
  return Math.max(1, Math.ceil(Array.from(serialized).length / 4));
}

type RpcStatusWaiter = {
  predicate: (text: string | undefined) => boolean;
  resolve: (text: string | undefined) => void;
};

type RpcDriverState = {
  child: ChildProcess;
  stdoutLines: string[];
  statusHistory: Array<string | undefined>;
  responses: Map<string, Record<string, unknown>>;
  responseWaiters: Map<string, (response: Record<string, unknown>) => void>;
  statusWaiters: RpcStatusWaiter[];
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  exitPromise: Promise<{ code: number | null; stderr: string }>;
};

type WaitForRpcStatusOptions = {
  state: RpcDriverState;
  predicate: (text: string | undefined) => boolean;
  fromIndex: number;
  timeoutMs: number;
};

async function _spawnRpcChild(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs: readonly string[];
  }>,
): Promise<ChildProcess> {
  const { fixture } = options;
  const preloadHref = pathToFileURL(join(fixture.root, "cli-preload.mjs")).href;
  const logPath = join(fixture.root, `rpc-spawns-${Date.now()}.jsonl`);
  await writeFile(logPath, "", "utf8");
  const config = {
    logPath,
    role: "wrapper",
    preloadHref,
    ollamaPort: fixture.ollamaPort,
    sinkPort: fixture.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: 48 * 2 ** 30,
  };
  const importUrl = new URL(preloadHref);
  importUrl.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(config), "utf8").toString("base64url"),
  );
  const args = [
    "--import",
    importUrl.href,
    MAGPIE_MAIN_PATH,
    "--mode",
    "rpc",
    ...options.extraArgs,
  ];
  return spawn(process.execPath, args, {
    cwd: fixture.project,
    env: {
      PATH: process.env["PATH"],
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      MAGPIE_HOME: fixture.birdHome,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function _onRpcStdoutLine(
  options: Readonly<{ state: RpcDriverState; rawLine: string }>,
): void {
  const { state, rawLine } = options;
  const line = rawLine.trim();
  if (line === "") {
    return;
  }
  state.stdoutLines.push(line);
  const parsed = JSON.parse(line) as Record<string, unknown>;
  if (parsed["type"] === "response" && typeof parsed["id"] === "string") {
    const waiter = state.responseWaiters.get(parsed["id"]);
    if (waiter !== undefined) {
      state.responseWaiters.delete(parsed["id"]);
      waiter(parsed);
    } else {
      state.responses.set(parsed["id"], parsed);
    }
  }
  if (
    parsed["type"] === "extension_ui_request" &&
    parsed["method"] === "setStatus" &&
    parsed["statusKey"] === MAGPIE_RUNTIME_STATUS_KEY
  ) {
    const text =
      typeof parsed["statusText"] === "string"
        ? parsed["statusText"]
        : undefined;
    state.statusHistory.push(text);
    const remaining: RpcStatusWaiter[] = [];
    state.statusWaiters.forEach((waiter) => {
      if (waiter.predicate(text)) {
        waiter.resolve(text);
      } else {
        remaining.push(waiter);
      }
    });
    state.statusWaiters = remaining;
  }
}

function _sendRpcCommand(
  options: Readonly<{
    state: RpcDriverState;
    command: Readonly<Record<string, unknown>>;
  }>,
): Promise<Record<string, unknown>> {
  const { state, command } = options;
  const id = String(command["id"]);
  const existing = state.responses.get(id);
  if (existing !== undefined) {
    state.responses.delete(id);
    return Promise.resolve(existing);
  }
  return new Promise((resolveCmd, rejectCmd) => {
    const timer = setTimeout(() => {
      state.responseWaiters.delete(id);
      rejectCmd(
        new Error(
          `Timed out waiting for RPC response ${id}. stderr=${state.stderr}`,
        ),
      );
    }, 15_000);
    timer.unref?.();
    state.responseWaiters.set(id, (response) => {
      clearTimeout(timer);
      resolveCmd(response);
    });
    state.child.stdin?.write(`${JSON.stringify(command)}\n`);
  });
}

function _waitForRpcStatus(
  options: Readonly<WaitForRpcStatusOptions>,
): Promise<string | undefined> {
  const { state, predicate, fromIndex, timeoutMs } = options;
  const recentStatuses = state.statusHistory.slice(fromIndex);
  if (recentStatuses.some(predicate)) {
    return Promise.resolve(recentStatuses.find(predicate));
  }
  return new Promise((resolveStatus, rejectStatus) => {
    const entry: RpcStatusWaiter = {
      predicate,
      resolve: (text) => {
        clearTimeout(timer);
        resolveStatus(text);
      },
    };
    const timer = setTimeout(() => {
      state.statusWaiters = state.statusWaiters.filter((item) => {
        return item !== entry;
      });
      rejectStatus(
        new Error(
          `Timed out waiting for magpie-runtime status from index ${fromIndex}. history=${JSON.stringify(state.statusHistory)} stderr=${state.stderr}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    state.statusWaiters.push(entry);
  });
}

function _createRpcDriverState(child: ChildProcess): RpcDriverState {
  let resolveExit!: (result: { code: number | null; stderr: string }) => void;
  const exitPromise = new Promise<{ code: number | null; stderr: string }>(
    (resolveFn) => {
      resolveExit = resolveFn;
    },
  );
  const state: RpcDriverState = {
    child,
    stdoutLines: [],
    statusHistory: [],
    responses: new Map(),
    responseWaiters: new Map(),
    statusWaiters: [],
    stderr: "",
    exited: false,
    exitCode: null,
    exitPromise,
  };
  child.once("close", (code) => {
    state.exited = true;
    state.exitCode = code;
    resolveExit({ code, stderr: state.stderr });
  });
  return state;
}

function _attachRpcStreamListeners(state: RpcDriverState): void {
  state.child.stderr?.on("data", (chunk: Buffer) => {
    state.stderr += chunk.toString("utf8");
  });
  let stdoutBuffer = "";
  state.child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    lines.forEach((rawLine) => {
      _onRpcStdoutLine({ state, rawLine });
    });
  });
}

function _buildRpcDriverFacade(state: RpcDriverState): RpcSessionDriver {
  return {
    sendCommand: (command) => {
      return _sendRpcCommand({ state, command });
    },
    waitForStatus: ({ predicate, fromIndex = 0, timeoutMs = 15_000 }) => {
      return _waitForRpcStatus({ state, predicate, fromIndex, timeoutMs });
    },
    getStatusHistory: () => {
      return [...state.statusHistory];
    },
    getAllStdoutLines: () => {
      return [...state.stdoutLines];
    },
    getStderr: () => {
      return state.stderr;
    },
    isAlive: () => {
      return !state.exited && state.exitCode === null;
    },
    close: async () => {
      state.child.stdin?.end();
      const timeout = setTimeout(() => {
        state.child.kill("SIGKILL");
      }, 10_000);
      timeout.unref?.();
      try {
        return await state.exitPromise;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

async function _startRpcDriver(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs?: readonly string[];
  }>,
): Promise<RpcSessionDriver> {
  const child = await _spawnRpcChild({
    fixture: options.fixture,
    extraArgs: options.extraArgs ?? [],
  });
  const state = _createRpcDriverState(child);
  _attachRpcStreamListeners(state);
  return _buildRpcDriverFacade(state);
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI child lock, transport, and lease lifecycle", () => {
  it.each([
    {
      label: "json print",
      args: ["--mode", "json", "--print", "--no-session"],
    },
    { label: "text print", args: ["--print", "--no-session"] },
  ])(
    "fails nonzero in $label mode with zero chat requests when child startup detects drift",
    async ({ args }) => {
      const fixture = await _buildFixture();
      const secretSentinel = "SECRET_PROMPT_DO_NOT_LEAK_7171";
      const result = await fixture.runCli({
        args,
        input: `${secretSentinel}\n`,
        handlers: {
          tags: (_request, context) => {
            if (context.callIndex === 0) {
              return undefined;
            }
            return {
              status: 200,
              body: createObservedTagsPayload([
                createObservedTagRow({ digest: WRONG_BUILD_DIGEST }),
              ]),
            };
          },
        },
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.chatRequests).toEqual([]);
      expect(result.sinkHits).toBe(0);
      expect(result.stderr).toContain(WRONG_BUILD_DIGEST);
      expect(result.stderr).not.toContain(secretSentinel);
      if (args.includes("json")) {
        expect(() => {
          return _parseJsonLines(result.stdout);
        }).not.toThrow();
      }
    },
    30_000,
  );

  it("stops before the second chat request when residency is lost between tool turns", async () => {
    const fixture = await _buildFixture();
    const sampleFile = join(fixture.project, "note.txt");
    await writeFile(sampleFile, "hello from note\n", "utf8");
    let dropResident = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read note.txt and summarize it.\n",
      handlers: {
        ps: (_request, context) => {
          // Drop residency after turn 1 post-check so turn 2 fails pre-send.
          if (dropResident && context.callIndex >= 8) {
            return { status: 200, body: createSyntheticPsPayload([]) };
          }
          return undefined;
        },
        chat: (request, context) => {
          if (context.callIndex === 0) {
            dropResident = true;
            return {
              status: 200,
              headers: {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
              },
              body: _buildToolCallSseBody({
                toolCallId: "call_read_1",
                toolName: "read",
                argumentsJson: JSON.stringify({ path: "note.txt" }),
                promptTokens: _estimateBodyPromptTokens(request.body),
              }),
            };
          }
          return undefined;
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(
      result.requests.some(({ path }) => {
        return path === "/api/generate";
      }),
    ).toBe(false);
    expect(result.sinkHits).toBe(0);
    expect(result.stderr).toContain("ollama ps");
    const events = _parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(true);
  }, 30_000);

  it("replaces a tool-calling assistant turn with empty error content when post-chat verification fails", async () => {
    const fixture = await _buildFixture();
    const sampleFile = join(fixture.project, "post-check-note.txt");
    await writeFile(sampleFile, "should not be read\n", "utf8");
    let dropResident = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read post-check-note.txt.\n",
      handlers: {
        ps: () => {
          if (dropResident) {
            return { status: 200, body: createSyntheticPsPayload([]) };
          }
          return undefined;
        },
        chat: (request) => {
          dropResident = true;
          return {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
            },
            body: _buildToolCallSseBody({
              toolCallId: "call_read_blocked",
              toolName: "read",
              argumentsJson: JSON.stringify({ path: "post-check-note.txt" }),
              promptTokens: _estimateBodyPromptTokens(request.body),
            }),
          };
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(result.sinkHits).toBe(0);
    expect(result.stderr).toContain("ollama ps");
    const events = _parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(false);
    const assistantEnds = events.filter((event) => {
      const message = event["message"] as Record<string, unknown> | undefined;
      return (
        event["type"] === "message_end" && message?.["role"] === "assistant"
      );
    });
    expect(assistantEnds.length).toBeGreaterThanOrEqual(1);
    const finalAssistant = assistantEnds[assistantEnds.length - 1]?.["message"];
    expect(finalAssistant).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
    });
  }, 30_000);

  it.each([307, 308] as const)(
    "denies HTTP %d chat redirect with zero sink hits after positive sink control",
    async (redirectStatus) => {
      const fixture = await _buildFixture();
      expect(await fixture.verifySinkReachable()).toBe(1);

      const trapPath = `/chat-${redirectStatus}-trap-secret`;
      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session"],
        input: "Reply with OK.\n",
        handlers: {
          chat: (_request, context) => {
            return {
              status: redirectStatus,
              headers: { location: `${context.sinkUrl}${trapPath}` },
            };
          },
        },
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.sinkHits).toBe(0);
      expect(result.chatRequests).toHaveLength(1);
      expect(result.stderr).toContain("redirect");
      expect(result.stderr).not.toContain(trapPath);
      expect(() => {
        return _parseJsonLines(result.stdout);
      }).not.toThrow();
    },
    30_000,
  );

  it("blocks a transient-error retry when the retry pre-send check fails, sending zero additional chat requests", async () => {
    const fixture = await _buildFixture();
    let sawFirstChat = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        ps: () => {
          if (sawFirstChat) {
            return { status: 200, body: createSyntheticPsPayload([]) };
          }
          return undefined;
        },
        chat: () => {
          sawFirstChat = true;
          return {
            status: 503,
            headers: { "retry-after": "0" },
            body: { error: { message: "temporarily unavailable" } },
          };
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(result.sinkHits).toBe(0);
    expect(result.stderr).toContain("ollama ps");
    expect(() => {
      return _parseJsonLines(result.stdout);
    }).not.toThrow();
  }, 30_000);

  it("verifies RPC status events, same-dir restore, foreign switch denial, fork, new, reload, and persistent latch", async () => {
    let dropResident = false;
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          if (dropResident) {
            return { status: 200, body: createSyntheticPsPayload([]) };
          }
          return undefined;
        },
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });

    const realProject = await realpath(fixture.project).catch(() => {
      return resolve(fixture.project);
    });
    const sessionDir = join(
      fixture.birdHome,
      "agent",
      "sessions",
      _encodeSessionCwd(realProject),
    );
    const foreignDir = join(fixture.root, "foreign");
    const reloadExt = join(fixture.root, "reload-ext.mjs");
    await Promise.all([
      mkdir(sessionDir, { recursive: true }),
      mkdir(foreignDir, { recursive: true }),
      writeFile(
        reloadExt,
        `export default function (pi) {\n  pi.registerCommand("probe-reload", {\n    description: "trigger reload",\n    handler: async (_args, ctx) => { await ctx.reload(); },\n  });\n}\n`,
        "utf8",
      ),
    ]);

    const nowIso = new Date().toISOString();
    const foreignFile = join(foreignDir, "foreign.jsonl");
    const sameDirFile = join(sessionDir, "2026-12-20_same01.jsonl");
    await Promise.all([
      writeFile(
        foreignFile,
        `${JSON.stringify({ type: "session", version: 3, id: "foreign01", timestamp: nowIso, cwd: realProject })}\n`,
        "utf8",
      ),
      writeFile(
        sameDirFile,
        [
          {
            type: "session",
            version: 3,
            id: "same01",
            timestamp: nowIso,
            cwd: realProject,
          },
          {
            type: "model_change",
            id: "mc1",
            parentId: null,
            timestamp: nowIso,
            provider: "openai",
            modelId: "gpt-4o",
          },
          {
            type: "message",
            id: "m1",
            parentId: "mc1",
            timestamp: nowIso,
            message: { role: "user", content: "earlier turn", timestamp: 1 },
          },
        ]
          .map((record) => {
            return JSON.stringify(record);
          })
          .join("\n")
          .concat("\n"),
        "utf8",
      ),
    ]);

    const rpc = await _startRpcDriver({
      fixture,
      extraArgs: ["--extension", reloadExt],
    });
    let rpcClosed = false;
    try {
      const readyStatus = await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("ready ·");
        },
      });
      expect(readyStatus).toContain(
        `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
      );
      expect(readyStatus).toContain("?/131072");

      // Denied foreign switch must leave the healthy session active.
      const foreignSwitch = await rpc.sendCommand({
        id: "foreign",
        type: "switch_session",
        sessionPath: foreignFile,
      });
      const foreignData = foreignSwitch["data"] as
        | { cancelled?: boolean }
        | undefined;
      expect(
        foreignSwitch["success"] === false || foreignData?.cancelled === true,
      ).toBe(true);

      // Same-dir switch restores openai/gpt-4o to ollama/inkling-2-mini-128k.
      const sameSwitch = await rpc.sendCommand({
        id: "same",
        type: "switch_session",
        sessionPath: sameDirFile,
      });
      expect(sameSwitch["success"]).toBe(true);
      const stateAfterRestore = await rpc.sendCommand({
        id: "state1",
        type: "get_state",
      });
      expect(stateAfterRestore["data"]).toMatchObject({
        model: {
          provider: MAGPIE_MODEL.provider,
          id: MAGPIE_MODEL.id,
        },
      });

      // Fork, new_session, and reload preserve lock and clear/republish status.
      expect(
        (await rpc.sendCommand({ id: "fork1", type: "fork", entryId: "m1" }))[
          "success"
        ],
      ).toBe(true);
      expect(
        (await rpc.sendCommand({ id: "new1", type: "new_session" }))["success"],
      ).toBe(true);
      const reloadCursor = rpc.getStatusHistory().length;
      expect(
        (
          await rpc.sendCommand({
            id: "reload1",
            type: "prompt",
            message: "/probe-reload",
          })
        )["success"],
      ).toBe(true);
      const reloadReady = await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("ready ·");
        },
        fromIndex: reloadCursor,
      });
      expect(reloadReady).toMatch(/^ready ·/);
      const reloadTransitions = rpc.getStatusHistory().slice(reloadCursor);
      expect(reloadTransitions).toContain(undefined);
      expect(reloadTransitions.at(-1)).toMatch(/^ready ·/);

      // Trigger child failure on next reload; verify fresh post-reload status
      // replaces ready with blocked and RPC remains alive.
      const failCursor = rpc.getStatusHistory().length;
      dropResident = true;
      const reloadFail = await rpc.sendCommand({
        id: "reload-fail",
        type: "prompt",
        message: "/probe-reload",
      });
      expect(reloadFail).toMatchObject({
        success: true,
        data: { disposition: "handled" },
      });
      await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("blocked ·");
        },
        fromIndex: failCursor,
      });
      const failTransitions = rpc.getStatusHistory().slice(failCursor);
      expect(failTransitions).toContain(undefined);
      expect(
        failTransitions.some((text) => {
          return text !== undefined && text.startsWith("waiting ·");
        }),
      ).toBe(true);
      expect(failTransitions.at(-1)).toMatch(/^blocked ·/);
      expect(rpc.isAlive()).toBe(true);
      expect(rpc.getStderr()).toContain("ollama ps");

      // Restore healthy Ollama; another reload must not clear the latch.
      const postLatchCursor = rpc.getStatusHistory().length;
      dropResident = false;
      const reloadAfterLatch = await rpc.sendCommand({
        id: "reload-after-latch",
        type: "prompt",
        message: "/probe-reload",
      });
      expect(reloadAfterLatch).toMatchObject({
        success: true,
        data: { disposition: "handled" },
      });
      await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("blocked ·");
        },
        fromIndex: postLatchCursor,
      });
      const postLatchTransitions = rpc
        .getStatusHistory()
        .slice(postLatchCursor);
      expect(postLatchTransitions).toContain(undefined);
      expect(
        postLatchTransitions.some((text) => {
          return (
            text !== undefined &&
            (text.startsWith("ready ·") || text.startsWith("waiting ·"))
          );
        }),
      ).toBe(false);
      expect(postLatchTransitions.at(-1)).toMatch(/^blocked ·/);

      // Verify blocked prompt settles as handled and never starts chat.
      const blockedPrompt = await rpc.sendCommand({
        id: "blocked-prompt",
        type: "prompt",
        message: "should not reach provider",
      });
      expect(blockedPrompt).toMatchObject({
        success: true,
        data: { disposition: "handled" },
      });
      const stateAfterBlocked = await rpc.sendCommand({
        id: "state-after-blocked",
        type: "get_state",
      });
      expect(stateAfterBlocked["success"]).toBe(true);
      expect(rpc.getStatusHistory().at(-1)).toMatch(/^blocked ·/);
      expect(rpc.isAlive()).toBe(true);
      expect(() => {
        rpc.getAllStdoutLines().forEach((line) => {
          JSON.parse(line);
        });
      }).not.toThrow();

      await rpc.close();
      rpcClosed = true;
      expect(chatPaths).toHaveLength(0);
    } finally {
      if (!rpcClosed) {
        await rpc.close();
      }
    }

    // A fresh healthy process still succeeds afterward.
    const healthy = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });
    expect(healthy.timedOut).toBe(false);
    expect(healthy.code, healthy.stderr).toBe(0);
    expect(healthy.chatRequests).toHaveLength(1);
    expect(healthy.sinkHits).toBe(0);
    expect(() => {
      return _parseJsonLines(healthy.stdout);
    }).not.toThrow();
  }, 45_000);
});
