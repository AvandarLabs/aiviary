import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../session/bindSession.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../session/status.ts";
import {
  MAGPIE_MAIN_PATH,
  buildSseChatFrames,
  createCliFixture,
  createSseChatResponse,
  estimateChatPayloadTokens,
} from "./cliFixture.ts";
import type {
  CliEndpointResponse,
  CliFixture,
  CliServerHandlers,
} from "./cliFixture.ts";
import { createSyntheticPsPayload } from "./observations.ts";

const fixtures: CliFixture[] = [];

type RpcDriverEvent = Record<string, unknown>;

type RpcWaiter<TValue> = {
  predicate: (value: TValue) => boolean;
  resolve: (value: TValue) => void;
};

type RpcDriverState = {
  child: ChildProcess;
  isDetached: boolean;
  stdoutLines: string[];
  events: RpcDriverEvent[];
  statusHistory: Array<string | undefined>;
  responses: Map<string, RpcDriverEvent>;
  responseWaiters: Map<string, (response: RpcDriverEvent) => void>;
  eventWaiters: Array<RpcWaiter<RpcDriverEvent>>;
  statusWaiters: Array<RpcWaiter<string | undefined>>;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  exitPromise: Promise<{ code: number | null; stderr: string }>;
};

type RpcDriver = {
  sendCommand: (
    command: Readonly<Record<string, unknown>>,
  ) => Promise<RpcDriverEvent>;
  waitForEvent: (
    options: Readonly<{
      predicate: (event: Readonly<RpcDriverEvent>) => boolean;
      fromIndex?: number;
      timeoutMs?: number;
    }>,
  ) => Promise<RpcDriverEvent>;
  waitForStatus: (
    options: Readonly<{
      predicate: (text: string | undefined) => boolean;
      fromIndex?: number;
      timeoutMs?: number;
    }>,
  ) => Promise<string | undefined>;
  getEvents: () => RpcDriverEvent[];
  getStatusHistory: () => Array<string | undefined>;
  getAllStdoutLines: () => string[];
  getStderr: () => string;
  isAlive: () => boolean;
  close: () => Promise<{ code: number | null; stderr: string }>;
};

type WriteMarkerSseOptions = {
  markerPath: string;
  markerContent: string;
  text?: string;
  usage?: Readonly<Record<string, unknown>> | null;
  usagePlacement?: "final-frame" | "inline" | "omit";
  choiceUsage?: Readonly<Record<string, unknown>>;
  includeNullIntermediateUsage?: boolean;
};

type WaitFromListOptions<TValue> = {
  items: readonly TValue[];
  waiters: Array<RpcWaiter<TValue>>;
  predicate: (value: TValue) => boolean;
  fromIndex: number;
  timeoutMs: number;
  label: string;
  getStderr: () => string;
};

function _createDeferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
} {
  let resolveDeferred!: (value: TValue) => void;
  const promise = new Promise<TValue>((resolveFn) => {
    resolveDeferred = resolveFn;
  });
  return { promise, resolve: resolveDeferred };
}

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

function _findFinalAssistantMessage(
  events: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Record<string, unknown> | undefined {
  const assistantEnds = events.filter((event) => {
    const message = event["message"] as Record<string, unknown> | undefined;
    return event["type"] === "message_end" && message?.["role"] === "assistant";
  });
  return assistantEnds.at(-1)?.["message"] as
    | Record<string, unknown>
    | undefined;
}

function _buildPaddedPrompt(
  options: Readonly<{ sentinel: string; tokenPadding: number }>,
): string {
  const chunk = "alpha beta gamma delta epsilon zeta eta theta ";
  const targetChars = options.tokenPadding * 4;
  const repeats = Math.ceil(targetChars / chunk.length);
  return `Write marker.txt. ${options.sentinel}\n${chunk.repeat(repeats)}\n`;
}

function _createWriteMarkerResponse(
  options: Readonly<WriteMarkerSseOptions>,
): CliEndpointResponse {
  return createSseChatResponse({
    text: options.text,
    toolCall: {
      id: "call_write_marker",
      name: "write",
      argumentsJson: JSON.stringify({
        path: options.markerPath,
        content: options.markerContent,
      }),
    },
    finishReason: "tool_calls",
    includeNullIntermediateUsage: options.includeNullIntermediateUsage ?? true,
    choiceUsage: options.choiceUsage,
    usage: options.usage,
    usagePlacement: options.usagePlacement ?? "final-frame",
  });
}

function _createFollowUpTextResponse(
  options: Readonly<{ body: unknown; text: string }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    text: options.text,
    finishReason: "stop",
    includeNullIntermediateUsage: true,
    usagePlacement: "final-frame",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 4,
      total_tokens: tokens + 4,
    },
  });
}

async function _readPersistedSessionRecords(
  fixture: Readonly<CliFixture>,
): Promise<Array<Record<string, unknown>>> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    _encodeSessionCwd(realProject),
  );
  const files = (await readdir(sessionDir)).filter((name) => {
    return name.endsWith(".jsonl");
  });
  const contents = await Promise.all(
    files.map((fileName) => {
      return readFile(join(sessionDir, fileName), "utf8");
    }),
  );
  return contents.flatMap((content) => {
    return _parseJsonLines(content);
  });
}

async function _buildRpcPreloadHref(
  fixture: Readonly<CliFixture>,
): Promise<string> {
  const preloadHref = pathToFileURL(join(fixture.root, "cli-preload.mjs")).href;
  const logPath = join(fixture.root, `rpc-integrity-${Date.now()}.jsonl`);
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
  return importUrl.href;
}

async function _spawnRpcChild(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs: readonly string[];
  }>,
): Promise<{ child: ChildProcess; isDetached: boolean }> {
  const { fixture } = options;
  const importHref = await _buildRpcPreloadHref(fixture);
  const isDetached = process.platform !== "win32";
  const child = spawn(
    process.execPath,
    [
      "--import",
      importHref,
      MAGPIE_MAIN_PATH,
      "--mode",
      "rpc",
      ...options.extraArgs,
    ],
    {
      cwd: fixture.project,
      detached: isDetached,
      env: {
        PATH: process.env["PATH"],
        HOME: fixture.home,
        USERPROFILE: fixture.home,
        MAGPIE_HOME: fixture.birdHome,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin?.on("error", () => {});
  return { child, isDetached };
}

function _signalRpcProcessGroup(
  options: Readonly<{
    child: ChildProcess;
    isDetached: boolean;
    signal: NodeJS.Signals;
  }>,
): void {
  const { child, isDetached, signal } = options;
  if (isDetached && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        return;
      }
    }
  }
  child.kill(signal);
}

function _notifyWaiters<TValue>(
  options: Readonly<{ waiters: Array<RpcWaiter<TValue>>; value: TValue }>,
): Array<RpcWaiter<TValue>> {
  const remaining: Array<RpcWaiter<TValue>> = [];
  options.waiters.forEach((waiter) => {
    if (waiter.predicate(options.value)) {
      waiter.resolve(options.value);
    } else {
      remaining.push(waiter);
    }
  });
  return remaining;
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
  let parsed: RpcDriverEvent;
  try {
    parsed = JSON.parse(line) as RpcDriverEvent;
  } catch {
    return;
  }
  state.events.push(parsed);
  state.eventWaiters = _notifyWaiters({
    waiters: state.eventWaiters,
    value: parsed,
  });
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
    state.statusWaiters = _notifyWaiters({
      waiters: state.statusWaiters,
      value: text,
    });
  }
}

function _waitFromList<TValue>(
  options: Readonly<WaitFromListOptions<TValue>>,
): Promise<TValue> {
  const existing = options.items.slice(options.fromIndex);
  const matchIndex = existing.findIndex(options.predicate);
  if (matchIndex !== -1) {
    return Promise.resolve(existing[matchIndex] as TValue);
  }
  return new Promise((resolveValue, rejectValue) => {
    const entry: RpcWaiter<TValue> = {
      predicate: options.predicate,
      resolve: (value) => {
        clearTimeout(timer);
        resolveValue(value);
      },
    };
    const timer = setTimeout(() => {
      const idx = options.waiters.indexOf(entry);
      if (idx !== -1) {
        options.waiters.splice(idx, 1);
      }
      rejectValue(
        new Error(
          `Timed out waiting for ${options.label}. stderr=${options.getStderr()}`,
        ),
      );
    }, options.timeoutMs);
    timer.unref?.();
    options.waiters.push(entry);
  });
}

function _sendRpcCommand(
  options: Readonly<{
    state: RpcDriverState;
    command: Readonly<Record<string, unknown>>;
  }>,
): Promise<RpcDriverEvent> {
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
    }, 20_000);
    timer.unref?.();
    state.responseWaiters.set(id, (response) => {
      clearTimeout(timer);
      resolveCmd(response);
    });
    state.child.stdin?.write(`${JSON.stringify(command)}\n`);
  });
}

function _createRpcDriverState(
  options: Readonly<{ child: ChildProcess; isDetached: boolean }>,
): RpcDriverState {
  let resolveExit!: (result: { code: number | null; stderr: string }) => void;
  const exitPromise = new Promise<{ code: number | null; stderr: string }>(
    (resolveFn) => {
      resolveExit = resolveFn;
    },
  );
  const state: RpcDriverState = {
    child: options.child,
    isDetached: options.isDetached,
    stdoutLines: [],
    events: [],
    statusHistory: [],
    responses: new Map(),
    responseWaiters: new Map(),
    eventWaiters: [],
    statusWaiters: [],
    stderr: "",
    exited: false,
    exitCode: null,
    exitPromise,
  };
  options.child.once("close", (code) => {
    state.exited = true;
    state.exitCode = code;
    resolveExit({ code, stderr: state.stderr });
  });
  return state;
}

function _attachRpcListeners(state: RpcDriverState): void {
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

async function _closeRpcDriver(
  state: Readonly<RpcDriverState>,
): Promise<{ code: number | null; stderr: string }> {
  state.child.stdin?.end();
  const timeout = setTimeout(() => {
    _signalRpcProcessGroup({
      child: state.child,
      isDetached: state.isDetached,
      signal: "SIGKILL",
    });
  }, 10_000);
  timeout.unref?.();
  try {
    return await state.exitPromise;
  } finally {
    clearTimeout(timeout);
  }
}

function _createRpcWaitMethods(
  state: RpcDriverState,
): Pick<RpcDriver, "waitForEvent" | "waitForStatus"> {
  const getStderr = (): string => {
    return state.stderr;
  };
  return {
    waitForEvent: ({ predicate, fromIndex = 0, timeoutMs = 20_000 }) => {
      return _waitFromList({
        items: state.events,
        waiters: state.eventWaiters,
        predicate,
        fromIndex,
        timeoutMs,
        label: "RPC event",
        getStderr,
      });
    },
    waitForStatus: ({ predicate, fromIndex = 0, timeoutMs = 20_000 }) => {
      return _waitFromList({
        items: state.statusHistory,
        waiters: state.statusWaiters,
        predicate,
        fromIndex,
        timeoutMs,
        label: "magpie-runtime status",
        getStderr,
      });
    },
  };
}

function _buildRpcDriverFacade(state: RpcDriverState): RpcDriver {
  return {
    sendCommand: (command) => {
      return _sendRpcCommand({ state, command });
    },
    ..._createRpcWaitMethods(state),
    getEvents: () => {
      return [...state.events];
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
    close: () => {
      return _closeRpcDriver(state);
    },
  };
}

async function _startRpcDriver(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs?: readonly string[];
  }>,
): Promise<RpcDriver> {
  const spawned = await _spawnRpcChild({
    fixture: options.fixture,
    extraArgs: options.extraArgs ?? [],
  });
  const state = _createRpcDriverState(spawned);
  _attachRpcListeners(state);
  return _buildRpcDriverFacade(state);
}

function _writeStreamingSseHeaders(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
}

function _waitUntilCloseOrRelease(
  options: Readonly<{ response: ServerResponse; release: Promise<void> }>,
): Promise<void> {
  return new Promise<void>((resolveWait) => {
    const onClose = (): void => {
      resolveWait();
    };
    options.response.once("close", onClose);
    void options.release.then(() => {
      options.response.removeListener("close", onClose);
      resolveWait();
    });
  });
}

function _createAbortStageResponse(
  options: Readonly<{
    tokens: number;
    onDeltaSent: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const frames = buildSseChatFrames({
    text: "PARTIAL_ABORT_STREAM",
    finishReason: "stop",
    includeNullIntermediateUsage: true,
    usage: {
      prompt_tokens: options.tokens,
      completion_tokens: 4,
      total_tokens: options.tokens + 4,
    },
  });
  return {
    status: 200,
    stream: async (response) => {
      _writeStreamingSseHeaders(response);
      response.write(frames[0]);
      options.onDeltaSent();
      await _waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.end();
      }
    },
  };
}

function _createTruncateStageResponse(
  options: Readonly<{
    onDeltaSent: () => void;
    release: Promise<void>;
  }>,
): CliEndpointResponse {
  const frames = buildSseChatFrames({
    toolCall: {
      id: "call_rpc_write_blocked",
      name: "write",
      argumentsJson: JSON.stringify({
        path: "marker.txt",
        content: "rpc-must-not-write\n",
      }),
    },
    finishReason: "tool_calls",
    includeNullIntermediateUsage: true,
    usage: { prompt_tokens: 1, completion_tokens: 12, total_tokens: 13 },
  });
  return {
    status: 200,
    stream: async (response) => {
      _writeStreamingSseHeaders(response);
      response.write(frames[0]);
      response.write(frames[1]);
      options.onDeltaSent();
      await _waitUntilCloseOrRelease({ response, release: options.release });
      if (!response.destroyed && !response.writableEnded) {
        response.write(frames[2]);
        response.end(frames[3]);
      }
    },
  };
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI input integrity and safe message blocking", () => {
  it("positive control: executes a verified write tool call and completes the second chat", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Create marker.txt with hello.\n",
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            const tokens = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "verified-write-ok\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 14,
                total_tokens: tokens + 14,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "DONE_SECOND_CHAT",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(2);
    expect(await readFile(marker, "utf8")).toBe("verified-write-ok\n");
    const events = _parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(true);
    expect(_findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
  }, 30_000);

  it("blocks a suspect truncated write tool call before execution in JSON print mode and session history", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    const privatePromptSentinel = "PRIVATE_PROMPT_SENTINEL_TRUNC_8841";
    let observedEstimate = 0;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print"],
      input: _buildPaddedPrompt({
        sentinel: privatePromptSentinel,
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            observedEstimate = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-be-written\n",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 14,
                total_tokens: 15,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_FOLLOW_UP",
          });
        },
      },
    });

    expect(observedEstimate).toBeGreaterThan(10_000);
    expect(result.timedOut).toBe(false);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.chatRequests).toHaveLength(1);
    const events = _parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(false);
    expect(_findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    });
    expect(result.code).toBe(1);
    const expectedThreshold = Math.max(2048, Math.ceil(observedEstimate * 0.3));
    const expectedShortfall = observedEstimate - 1;
    expect(result.stderr).toContain("possible input truncation");
    expect(result.stderr).toContain(`estimate=${observedEstimate}`);
    expect(result.stderr).toContain("raw=1");
    expect(result.stderr).toContain("reconstructed=1");
    expect(result.stderr).toContain("active window=131072");
    expect(result.stderr).toContain(`shortfall=${expectedShortfall}`);
    expect(result.stderr).toContain(`threshold=${expectedThreshold}`);
    expect(result.stderr).toContain("shorter fresh session");
    expect(result.stderr).not.toContain(privatePromptSentinel);

    // Persisted session history must never store executable tool calls.
    const records = await _readPersistedSessionRecords(fixture);
    const assistantEntries = records.filter((entry) => {
      const msg = entry["message"] as Record<string, unknown> | undefined;
      return entry["type"] === "message" && msg?.["role"] === "assistant";
    });
    expect(assistantEntries).toHaveLength(1);
    expect(assistantEntries[0]?.["message"]).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    });
  }, 30_000);

  it("blocks a truncated write tool call in text print mode without emitting blocked text", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    const privatePromptSentinel = "PRIVATE_TEXT_MODE_SENTINEL_2029";

    const result = await fixture.runCli({
      args: ["--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: privatePromptSentinel,
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (_request, context) => {
          if (context.callIndex === 0) {
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-text-mode\n",
              text: "UNSAFE_STREAMED_PREFIX",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 16,
                total_tokens: 17,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: _request.body,
            text: "ESCAPED_TEXT_FOLLOW_UP",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.chatRequests).toHaveLength(1);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain("UNSAFE_STREAMED_PREFIX");
    expect(result.stderr).toContain("possible input truncation");
    expect(result.stderr).toContain(BLOCKED_ASSISTANT_ERROR_MESSAGE);
    expect(result.stderr).not.toContain(privatePromptSentinel);
  }, 30_000);

  it("blocks a write tool call when final usage frame is omitted despite null intermediate usage", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    const privatePromptSentinel = "PRIVATE_MISSING_USAGE_SENTINEL_5512";

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: `Create marker.txt. ${privatePromptSentinel}\n`,
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-missing-usage\n",
              includeNullIntermediateUsage: true,
              usagePlacement: "omit",
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_MISSING_USAGE",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.chatRequests).toHaveLength(1);
    const events = _parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(false);
    expect(_findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("input unverified");
    expect(result.stderr).toContain("estimate=");
    expect(result.stderr).toContain("active window=131072");
    expect(result.stderr).toContain("threshold=");
    expect(result.stderr).toContain("shorter fresh session");
    expect(result.stderr).not.toContain(privatePromptSentinel);
  }, 30_000);

  it("blocks a valid write tool call when post-chat /api/ps verification fails", async () => {
    const fixture = await _buildFixture();
    const marker = join(fixture.project, "marker.txt");
    let dropResident = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Write marker.txt.\n",
      handlers: {
        ps: () => {
          if (dropResident) {
            return { status: 200, body: createSyntheticPsPayload([]) };
          }
          return undefined;
        },
        chat: (request, context) => {
          if (context.callIndex === 0) {
            dropResident = true;
            const tokens = estimateChatPayloadTokens(request.body);
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-post-ps-fail\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 14,
                total_tokens: tokens + 14,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_POST_PS_FAIL",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.chatRequests).toHaveLength(1);
    const events = _parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(false);
    expect(_findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ollama ps");
  }, 30_000);

  it.each([
    {
      label: "malformed top-level usage",
      buildResponse: () => {
        return _createWriteMarkerResponse({
          markerPath: "marker.txt",
          markerContent: "must-not-write-malformed\n",
          usage: {
            prompt_tokens: "corrupted",
            completion_tokens: 10,
            total_tokens: 10,
          },
        });
      },
    },
    {
      label: "conflicting choice-level usage without top-level usage",
      buildResponse: (tokens: number) => {
        return _createWriteMarkerResponse({
          markerPath: "marker.txt",
          markerContent: "must-not-write-choice-usage\n",
          usagePlacement: "omit",
          choiceUsage: {
            prompt_tokens: tokens,
            completion_tokens: 10,
            total_tokens: tokens + 10,
          },
        });
      },
    },
  ])(
    "blocks a write tool call on $label",
    async ({ buildResponse }) => {
      const fixture = await _buildFixture();
      const marker = join(fixture.project, "marker.txt");

      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session"],
        input: "Write marker.txt.\n",
        handlers: {
          chat: (request, context) => {
            if (context.callIndex === 0) {
              return buildResponse(estimateChatPayloadTokens(request.body));
            }
            return _createFollowUpTextResponse({
              body: request.body,
              text: "ESCAPED",
            });
          },
        },
      });

      expect(result.timedOut).toBe(false);
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(result.chatRequests).toHaveLength(1);
      const events = _parseJsonLines(result.stdout);
      expect(
        events.some((event) => {
          return event["type"] === "tool_execution_start";
        }),
      ).toBe(false);
      expect(_findFinalAssistantMessage(events)).toMatchObject({
        role: "assistant",
        stopReason: "error",
        content: [],
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("input unverified");
    },
    30_000,
  );

  it("reconciles fully cached turns and 5001/1500/500=7001 cache splits on the real CLI wire", async () => {
    const cachedFixture = await _buildFixture();
    let cachedTokens = 0;
    const cachedResult = await cachedFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with CACHED_OK.\n",
      handlers: {
        chat: (request) => {
          cachedTokens = estimateChatPayloadTokens(request.body);
          return createSseChatResponse({
            text: "CACHED_OK",
            finishReason: "stop",
            includeNullIntermediateUsage: true,
            usage: {
              prompt_tokens: cachedTokens,
              completion_tokens: 4,
              total_tokens: cachedTokens + 4,
              prompt_tokens_details: { cached_tokens: cachedTokens },
            },
          });
        },
      },
    });

    expect(cachedResult.code, cachedResult.stderr).toBe(0);
    const cachedAssistant = _findFinalAssistantMessage(
      _parseJsonLines(cachedResult.stdout),
    );
    expect(cachedAssistant).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      usage: { input: 0, cacheRead: cachedTokens, cacheWrite: 0 },
    });

    // Split: input=5001, cacheRead=1500, cacheWrite=500 -> raw=7001.
    const splitFixture = await _buildFixture();
    let splitEstimate = 0;
    const splitResult = await splitFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: "SPLIT_CACHE_PROMPT",
        tokenPadding: 5_000,
      }),
      handlers: {
        chat: (request) => {
          splitEstimate = estimateChatPayloadTokens(request.body);
          return createSseChatResponse({
            text: "SPLIT_OK",
            finishReason: "stop",
            includeNullIntermediateUsage: true,
            usage: {
              prompt_tokens: 7001,
              completion_tokens: 4,
              total_tokens: 7005,
              prompt_tokens_details: {
                cached_tokens: 1500,
                cache_write_tokens: 500,
              },
            },
          });
        },
      },
    });

    expect(splitEstimate).toBeGreaterThan(7001);
    expect(splitEstimate).toBeLessThanOrEqual(10_000);
    expect(splitResult.code, splitResult.stderr).toBe(0);
    const splitAssistant = _findFinalAssistantMessage(
      _parseJsonLines(splitResult.stdout),
    );
    expect(splitAssistant).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      usage: { input: 5001, cacheRead: 1500, cacheWrite: 500 },
    });

    // Exact shortfall threshold boundary on the real CLI wire must block.
    const boundaryFixture = await _buildFixture();
    const boundaryMarker = join(boundaryFixture.project, "marker.txt");
    let boundaryEstimate = 0;
    let boundaryReported = 0;
    const boundaryResult = await boundaryFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: "BOUNDARY_EXACT_PROMPT",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            boundaryEstimate = estimateChatPayloadTokens(request.body);
            const threshold = Math.max(2048, Math.ceil(boundaryEstimate * 0.3));
            boundaryReported = boundaryEstimate - threshold;
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write-boundary\n",
              usage: {
                prompt_tokens: boundaryReported,
                completion_tokens: 12,
                total_tokens: boundaryReported + 12,
                prompt_tokens_details: {
                  cached_tokens: 1500,
                  cache_write_tokens: 500,
                },
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "ESCAPED_BOUNDARY",
          });
        },
      },
    });

    expect(boundaryEstimate).toBeGreaterThan(10_000);
    await expect(stat(boundaryMarker)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(boundaryResult.chatRequests).toHaveLength(1);
    expect(boundaryResult.code).toBe(1);
    expect(boundaryResult.stderr).toContain("possible input truncation");
    expect(boundaryResult.stderr).toContain(`raw=${boundaryReported}`);
    expect(boundaryResult.stderr).toContain(
      `reconstructed=${boundaryReported}`,
    );
  }, 45_000);

  it("clears stale stream usage on mid-stream transport drop and exits 0 after auto-retry recovery", async () => {
    const fixture = await _buildFixture();
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: _buildPaddedPrompt({
        sentinel: "MIDSTREAM_DROP_RECOVERY",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            // Stream a stale bad usage chunk then abruptly drop the socket.
            const badFrames = buildSseChatFrames({
              text: "PARTIAL_DROP",
              finishReason: "stop",
              usagePlacement: "final-frame",
              usage: {
                prompt_tokens: 1,
                completion_tokens: 2,
                total_tokens: 3,
              },
              includeDone: false,
            });
            return {
              status: 200,
              stream: (response) => {
                _writeStreamingSseHeaders(response);
                response.write(badFrames[0]);
                response.write(badFrames[2]);
                response.destroy();
              },
            };
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "RECOVERED_AFTER_DROP",
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(2);
    expect(
      _findFinalAssistantMessage(_parseJsonLines(result.stdout)),
    ).toMatchObject({ role: "assistant", stopReason: "stop" });
  }, 30_000);

  it("handles 503 retry recovery with exit 0 and unrecovered transport loss with nonzero JSON exit", async () => {
    const retryFixture = await _buildFixture();
    const retryResult = await retryFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply after retry.\n",
      handlers: {
        chat: (request, context) => {
          if (context.callIndex === 0) {
            return {
              status: 503,
              headers: { "retry-after": "0" },
              body: { error: { message: "temporarily unavailable" } },
            };
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "RECOVERED_AFTER_503",
          });
        },
      },
    });

    expect(retryResult.timedOut).toBe(false);
    expect(retryResult.code, retryResult.stderr).toBe(0);
    expect(retryResult.chatRequests).toHaveLength(2);
    expect(
      _findFinalAssistantMessage(_parseJsonLines(retryResult.stdout)),
    ).toMatchObject({ role: "assistant", stopReason: "stop" });

    // Unrecovered transport loss in JSON mode must exit nonzero while
    // preserving the original transport error without latching integrity.
    const lossFixture = await _buildFixture();
    const lossResult = await lossFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Trigger transport loss.\n",
      handlers: {
        chat: () => {
          return {
            status: 500,
            headers: { "x-should-retry": "false" },
            body: { error: { message: "upstream socket dropped" } },
          };
        },
      },
    });

    expect(lossResult.timedOut).toBe(false);
    expect(lossResult.code).toBe(1);
    expect(lossResult.stderr).not.toContain("possible input truncation");
    expect(lossResult.stderr).not.toContain("input unverified");
    const lossAssistant = _findFinalAssistantMessage(
      _parseJsonLines(lossResult.stdout),
    );
    expect(lossAssistant).toMatchObject({
      role: "assistant",
      stopReason: "error",
    });
    expect(lossAssistant?.["errorMessage"]).not.toBe(
      BLOCKED_ASSISTANT_ERROR_MESSAGE,
    );
  }, 45_000);

  it("recomputes multi-turn estimates across read tool results and healthy writes, and stops on pre-send residency loss", async () => {
    const healthyFixture = await _buildFixture();
    const seedPath = join(healthyFixture.project, "seed.txt");
    const markerPath = join(healthyFixture.project, "marker.txt");
    await writeFile(seedPath, "seed-line\n".repeat(400), "utf8");
    const estimates: number[] = [];

    const healthyResult = await healthyFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read seed.txt then write marker.txt.\n",
      handlers: {
        chat: (request, context) => {
          const tokens = estimateChatPayloadTokens(request.body);
          estimates.push(tokens);
          if (context.callIndex === 0) {
            return createSseChatResponse({
              toolCall: {
                id: "call_read_seed",
                name: "read",
                argumentsJson: JSON.stringify({ path: "seed.txt" }),
              },
              finishReason: "tool_calls",
              includeNullIntermediateUsage: true,
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 10,
                total_tokens: tokens + 10,
              },
            });
          }
          if (context.callIndex === 1) {
            return _createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "written-after-read\n",
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 12,
                total_tokens: tokens + 12,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "MULTI_TURN_COMPLETE",
          });
        },
      },
    });

    expect(healthyResult.code, healthyResult.stderr).toBe(0);
    expect(healthyResult.chatRequests).toHaveLength(3);
    expect(estimates[1]).toBeGreaterThan(estimates[0] ?? 0);
    expect(await readFile(markerPath, "utf8")).toBe("written-after-read\n");

    // Pre-send residency loss between read tool result and turn 2 send.
    const driftFixture = await _buildFixture();
    await writeFile(join(driftFixture.project, "seed.txt"), "hello\n", "utf8");
    let dropBeforeTurn2 = false;
    let psCallsAfterTurn1 = 0;

    const driftResult = await driftFixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read seed.txt.\n",
      handlers: {
        ps: () => {
          if (dropBeforeTurn2) {
            psCallsAfterTurn1 += 1;
            // Allow turn 1 complete() check (2 PS calls) then drop for turn 2.
            if (psCallsAfterTurn1 >= 3) {
              return { status: 200, body: createSyntheticPsPayload([]) };
            }
          }
          return undefined;
        },
        chat: (request, context) => {
          const tokens = estimateChatPayloadTokens(request.body);
          if (context.callIndex === 0) {
            dropBeforeTurn2 = true;
            return createSseChatResponse({
              toolCall: {
                id: "call_read_seed_2",
                name: "read",
                argumentsJson: JSON.stringify({ path: "seed.txt" }),
              },
              finishReason: "tool_calls",
              includeNullIntermediateUsage: true,
              usage: {
                prompt_tokens: tokens,
                completion_tokens: 10,
                total_tokens: tokens + 10,
              },
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "SHOULD_NOT_SEND_TURN_2",
          });
        },
      },
    });

    expect(driftResult.code).toBe(1);
    expect(driftResult.chatRequests).toHaveLength(1);
    expect(driftResult.stderr).toContain("ollama ps");
  }, 45_000);

  it("proves RPC abort recovery, fresh compacted estimates, queued steer/follow-up blocking, and latch persistence across reload/fork/switch/reselect", async () => {
    const abortGate = _createDeferred<void>();
    const abortDeltaSent = _createDeferred<void>();
    const truncDeltaSent = _createDeferred<void>();
    const truncRelease = _createDeferred<void>();
    let chatStage: "abort" | "normal" | "truncate" = "abort";
    const observedChatEstimates: number[] = [];

    const fixture = await _buildFixture({
      handlers: {
        chat: (request) => {
          const tokens = estimateChatPayloadTokens(request.body);
          observedChatEstimates.push(tokens);
          if (chatStage === "abort") {
            return _createAbortStageResponse({
              tokens,
              onDeltaSent: () => {
                abortDeltaSent.resolve();
              },
              release: abortGate.promise,
            });
          }
          if (chatStage === "truncate") {
            return _createTruncateStageResponse({
              onDeltaSent: () => {
                truncDeltaSent.resolve();
              },
              release: truncRelease.promise,
            });
          }
          return _createFollowUpTextResponse({
            body: request.body,
            text: "NORMAL_RPC_REPLY",
          });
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
    const reloadExt = join(fixture.root, "reload-ext.mjs");
    await Promise.all([
      mkdir(sessionDir, { recursive: true }),
      writeFile(
        reloadExt,
        `export default function (pi) {\n  pi.registerCommand("probe-reload", {\n    description: "trigger reload",\n    handler: async (_args, ctx) => { await ctx.reload(); },\n  });\n}\n`,
        "utf8",
      ),
    ]);
    const sameDirFile = join(sessionDir, "2026-12-20_same-rpc.jsonl");
    await writeFile(
      sameDirFile,
      [
        {
          type: "session",
          version: 3,
          id: "same-rpc",
          timestamp: new Date().toISOString(),
          cwd: realProject,
        },
        {
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: "seed session", timestamp: 1 },
        },
      ]
        .map((entry) => {
          return JSON.stringify(entry);
        })
        .join("\n")
        .concat("\n"),
      "utf8",
    );

    const marker = join(fixture.project, "marker.txt");
    const rpc = await _startRpcDriver({
      fixture,
      extraArgs: ["--extension", reloadExt],
    });
    let closed = false;
    try {
      await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("ready ·");
        },
      });

      // 1. Abort mid-stream: preserves aborted stopReason, stays unlatched.
      const abortEventCursor = rpc.getEvents().length;
      const abortPromptPromise = rpc.sendCommand({
        id: "p-abort",
        type: "prompt",
        message: "Start streaming then abort.",
      });
      await abortDeltaSent.promise;
      expect(
        (await rpc.sendCommand({ id: "do-abort", type: "abort" }))["success"],
      ).toBe(true);
      abortGate.resolve();
      await abortPromptPromise;
      await rpc.waitForEvent({
        predicate: (event) => {
          return event["type"] === "agent_settled";
        },
        fromIndex: abortEventCursor,
      });
      expect(rpc.getStatusHistory().at(-1)).toMatch(/^ready ·/);

      // 2. Two large turns then compact -> Turn 3 uses fresh smaller estimate.
      chatStage = "normal";
      const largeChunk = "compaction-payload-token ".repeat(4_500);
      const t1Cursor = rpc.getEvents().length;
      await rpc.sendCommand({
        id: "p-large-1",
        type: "prompt",
        message: `Large turn 1: ${largeChunk}`,
      });
      await rpc.waitForEvent({
        predicate: (event) => {
          return event["type"] === "agent_settled";
        },
        fromIndex: t1Cursor,
      });

      const t2Cursor = rpc.getEvents().length;
      await rpc.sendCommand({
        id: "p-large-2",
        type: "prompt",
        message: `Large turn 2: ${largeChunk}`,
      });
      await rpc.waitForEvent({
        predicate: (event) => {
          return event["type"] === "agent_settled";
        },
        fromIndex: t2Cursor,
      });
      const preCompactEstimate = observedChatEstimates.at(-1) ?? 0;
      expect(preCompactEstimate).toBeGreaterThan(25_000);

      const compactResponse = await rpc.sendCommand({
        id: "do-compact",
        type: "compact",
      });
      expect(compactResponse["success"]).toBe(true);

      const t3Cursor = rpc.getEvents().length;
      const t3StatusCursor = rpc.getStatusHistory().length;
      await rpc.sendCommand({
        id: "p-small-after-compact",
        type: "prompt",
        message: "Short prompt after compaction.",
      });
      await rpc.waitForEvent({
        predicate: (event) => {
          return event["type"] === "agent_settled";
        },
        fromIndex: t3Cursor,
      });
      const postCompactEstimate = observedChatEstimates.at(-1) ?? 0;
      expect(postCompactEstimate).toBeLessThan(preCompactEstimate);
      const postCompactStatus = await rpc.waitForStatus({
        predicate: (text) => {
          return (
            text !== undefined && text.includes(`${postCompactEstimate}/131072`)
          );
        },
        fromIndex: t3StatusCursor,
      });
      expect(postCompactStatus).toMatch(/^ready ·/);

      // 3. Queue steer and follow_up BEFORE truncation failure latches.
      chatStage = "truncate";
      const chatsBeforeTrunc = observedChatEstimates.length;
      const truncEventCursor = rpc.getEvents().length;
      const truncStatusCursor = rpc.getStatusHistory().length;
      const truncPromptPromise = rpc.sendCommand({
        id: "p-trunc",
        type: "prompt",
        message: _buildPaddedPrompt({
          sentinel: "RPC_PRIVATE_TRUNC_SENTINEL",
          tokenPadding: 9_000,
        }),
      });
      await truncDeltaSent.promise;
      expect(
        (
          await rpc.sendCommand({
            id: "steer-before-fail",
            type: "steer",
            message: "Queued steer before failure",
          })
        )["success"],
      ).toBe(true);
      expect(
        (
          await rpc.sendCommand({
            id: "followup-before-fail",
            type: "follow_up",
            message: "Queued follow up before failure",
          })
        )["success"],
      ).toBe(true);
      truncRelease.resolve();
      await truncPromptPromise;
      await rpc.waitForEvent({
        predicate: (event) => {
          return event["type"] === "agent_settled";
        },
        fromIndex: truncEventCursor,
      });
      await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("blocked ·");
        },
        fromIndex: truncStatusCursor,
      });

      const chatsAfterTrunc = observedChatEstimates.length;
      expect(chatsAfterTrunc).toBe(chatsBeforeTrunc + 1);
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      const truncEvents = rpc.getEvents().slice(truncEventCursor);
      expect(
        truncEvents.some((event) => {
          return event["type"] === "tool_execution_start";
        }),
      ).toBe(false);
      expect(_findFinalAssistantMessage(truncEvents)).toMatchObject({
        role: "assistant",
        stopReason: "error",
        content: [],
        errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
      });
      expect(rpc.getStderr()).toContain("possible input truncation");
      expect(rpc.getStderr()).not.toContain("RPC_PRIVATE_TRUNC_SENTINEL");

      // 4. Fresh input, reselect, switch, fork, and reload stay latched.
      expect(
        await rpc.sendCommand({
          id: "after-latch-prompt",
          type: "prompt",
          message: "Should not run after latch",
        }),
      ).toMatchObject({ success: true, data: { disposition: "handled" } });

      expect(
        (
          await rpc.sendCommand({
            id: "reselect-locked",
            type: "set_model",
            provider: MAGPIE_MODEL.provider,
            modelId: MAGPIE_MODEL.id,
          })
        )["success"],
      ).toBe(true);
      expect(
        await rpc.sendCommand({
          id: "after-reselect",
          type: "prompt",
          message: "Still blocked after reselect",
        }),
      ).toMatchObject({ success: true, data: { disposition: "handled" } });

      expect(
        (
          await rpc.sendCommand({
            id: "switch-after-latch",
            type: "switch_session",
            sessionPath: sameDirFile,
          })
        )["success"],
      ).toBe(true);
      expect(
        (
          await rpc.sendCommand({
            id: "fork-after-latch",
            type: "fork",
            entryId: "m1",
          })
        )["success"],
      ).toBe(true);
      const reloadCursor = rpc.getStatusHistory().length;
      expect(
        await rpc.sendCommand({
          id: "reload-after-latch",
          type: "prompt",
          message: "/probe-reload",
        }),
      ).toMatchObject({ success: true, data: { disposition: "handled" } });
      await rpc.waitForStatus({
        predicate: (text) => {
          return text !== undefined && text.startsWith("blocked ·");
        },
        fromIndex: reloadCursor,
      });
      expect(
        await rpc.sendCommand({
          id: "after-reload",
          type: "prompt",
          message: "Still blocked after reload",
        }),
      ).toMatchObject({ success: true, data: { disposition: "handled" } });

      expect(observedChatEstimates.length).toBe(chatsAfterTrunc);
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(rpc.isAlive()).toBe(true);
      expect(() => {
        rpc.getAllStdoutLines().forEach((line) => {
          JSON.parse(line);
        });
      }).not.toThrow();

      await rpc.close();
      closed = true;

      // Persisted session files must never retain executable calls from the
      // rejected assistant response.
      const rpcRecords = await _readPersistedSessionRecords(fixture);
      const leakedWriteCall = rpcRecords.some((entry) => {
        const msg = entry["message"] as Record<string, unknown> | undefined;
        const content = msg?.["content"];
        return (
          Array.isArray(content) &&
          content.some((block) => {
            const record = block as Record<string, unknown>;
            return (
              record["type"] === "toolCall" &&
              record["id"] === "call_rpc_write_blocked"
            );
          })
        );
      });
      expect(leakedWriteCall).toBe(false);
    } finally {
      abortGate.resolve();
      truncRelease.resolve();
      if (!closed) {
        await rpc.close();
      }
    }
  }, 60_000);
});
