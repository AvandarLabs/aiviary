import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../session/buildStatus.ts";
import {
  OBSERVED_MODEL_ID,
  createObservedShowPayload,
  createObservedTagsPayload,
  createSyntheticAcquirePayload,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "./observations.ts";

/** Absolute path to Magpie's real CLI entry point. */
export const MAGPIE_MAIN_PATH = fileURLToPath(
  new URL("../../main.ts", import.meta.url),
);

const DEFAULT_AVAILABLE_MEMORY_BYTES = 48 * 2 ** 30;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_WARM_LEASE_MS = 20 * 60_000;
const RENEWED_LEASE_MS = 10 * 60_000;

const RECORD_SCHEMA = z.record(z.string(), z.unknown());
const SPAWN_RECORD_SCHEMA = z.object({
  kind: z.literal("spawn"),
  role: z.enum(["wrapper", "child"]),
  op: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
});

/** Recorded child-process spawn emitted by the test preload. */
export type CliSpawnRecord = {
  role: "wrapper" | "child";
  op: string;
  command: string;
  args: string[];
  cwd: string;
};

/** Captured HTTP request received by the fixture's loopback Ollama server. */
export type CliHttpRequest = {
  method: string;
  path: string;
  rawBody: string;
  body: unknown;
};

/** Custom HTTP response returned by an endpoint handler override. */
export type CliEndpointResponse = {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: string | Record<string, unknown>;
  delayMs?: number;
  stream?: (response: ServerResponse) => Promise<void> | void;
};

/** Tool call descriptor serialized into OpenAI SSE delta frames. */
export type CliSseToolCall = {
  id: string;
  name: string;
  argumentsJson: string;
};

/** Options for constructing realistic OpenAI SSE chat completion frames. */
export type BuildSseChatFramesOptions = {
  model?: string;
  text?: string;
  toolCall?: Readonly<CliSseToolCall>;
  finishReason?: "stop" | "tool_calls" | "length";
  includeNullIntermediateUsage?: boolean;
  choiceUsage?: Readonly<Record<string, unknown>>;
  usage?: Readonly<Record<string, unknown>> | null;
  usagePlacement?: "final-frame" | "inline" | "omit";
  includeDone?: boolean;
};

/** Endpoint handler callback for scripted preflight or chat behavior. */
export type CliEndpointHandler = (
  request: Readonly<CliHttpRequest>,
  context: Readonly<{ sinkUrl: string; callIndex: number }>,
) =>
  | CliEndpointResponse
  | Promise<CliEndpointResponse>
  | undefined
  | Promise<undefined>;

/** Per-endpoint scripted overrides for the fixture's fake Ollama server. */
export type CliServerHandlers = {
  tags?: CliEndpointHandler;
  show?: CliEndpointHandler;
  ps?: CliEndpointHandler;
  generate?: CliEndpointHandler;
  chat?: CliEndpointHandler;
};

/** Options for creating a disposable real-CLI Magpie test fixture. */
export type CreateCliFixtureOptions = {
  /** Initial server resident mode (`"warm"` skips load; `"cold"` is empty). */
  initialResident?: "warm" | "cold";
  /** Default assistant reply text for `/v1/chat/completions`. */
  replyText?: string;
  /** Optional endpoint handler overrides applied to the loopback server. */
  handlers?: Readonly<CliServerHandlers>;
};

/** Options for one `runCli()` execution against the fixture. */
export type RunCliOptions = {
  args: readonly string[];
  input?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Controlled `process.availableMemory()` return value in the preload.
   * Pass `"unavailable"` to simulate an `undefined` memory reading.
   */
  availableMemoryBytes?: number | "unavailable";
  /** When true, sockets to `127.0.0.1:11434` fail with `ECONNREFUSED`. */
  ollamaUnavailable?: boolean;
  /** Optional per-run server handler overrides. */
  handlers?: Readonly<CliServerHandlers>;
  /** Reset resident state before this run (`"warm"` or `"cold"`). */
  initialResident?: "warm" | "cold";
  /** Bounded execution timeout in milliseconds (defaults to 20000 ms). */
  timeoutMs?: number;
};

/** Result of one controlled real-CLI execution. */
export type RunCliResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  spawns: CliSpawnRecord[];
  requests: CliHttpRequest[];
  chatRequests: CliHttpRequest[];
  unexpectedRequests: CliHttpRequest[];
  sinkHits: number;
};

/** Handle for a disposable real-CLI Magpie fixture with redirect sink. */
export type CliFixture = {
  root: string;
  project: string;
  home: string;
  birdHome: string;
  ollamaPort: number;
  sinkPort: number;
  sinkUrl: string;
  /** Runs real `birds/magpie/src/main.ts` under the remapping preload. */
  runCli: (options: Readonly<RunCliOptions>) => Promise<RunCliResult>;
  /**
   * Independent positive control proving the preload allows connections to
   * the redirect sink when a redirect is followed, then resets the counter.
   */
  verifySinkReachable: () => Promise<number>;
  /** Resets captured counters and optionally updates resident mode. */
  reset: (initialResident?: "warm" | "cold") => void;
  /** Stops both HTTP servers and deletes the disposable temporary root. */
  close: () => Promise<void>;
};

/** Parsed JSON event emitted on stdout by a Magpie RPC child session. */
export type RpcDriverEvent = Record<string, unknown>;

/** Options for launching a managed Magpie `--mode rpc` child session. */
export type StartRpcOptions = {
  fixture: Readonly<CliFixture>;
  extraArgs?: readonly string[];
  failMagpieReloadMarkerPath?: string;
};

/** Handle driving one Magpie `--mode rpc` child with POSIX group teardown. */
export type RpcSessionDriver = {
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

type EndpointKey = "tags" | "show" | "ps" | "generate" | "chat";

type ChatUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

type FixtureWorkspace = {
  root: string;
  project: string;
  home: string;
  birdHome: string;
  preloadHref: string;
};

type PreloadConfig = {
  logPath: string;
  role: "wrapper" | "child";
  preloadHref: string;
  ollamaPort: number | undefined;
  sinkPort: number;
  availableMemoryMode: "bytes" | "undefined";
  availableMemoryBytes: number | undefined;
  failMagpieReloadMarkerPath?: string;
};

type MutableServerState = {
  isLoaded: boolean;
  expiresAtMs: number;
  replyText: string;
  handlers: Readonly<CliServerHandlers>;
  requests: CliHttpRequest[];
  chatRequests: CliHttpRequest[];
  unexpectedRequests: CliHttpRequest[];
  callCounts: Record<EndpointKey, number>;
};

type SpawnProcessOptions = {
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  input: string | undefined;
  timeoutMs: number;
};

type SpawnProcessOutcome = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};

type FixtureRuntime = {
  root: string;
  project: string;
  home: string;
  birdHome: string;
  preloadHref: string;
  defaultInitialResident: "warm" | "cold";
  defaultHandlers: Readonly<CliServerHandlers>;
  ollamaPort: number;
  sinkPort: number;
  sinkUrl: string;
  state: MutableServerState;
  getSinkHits: () => number;
  resetSinkHits: () => void;
  nextRunId: () => number;
};

type DispatchValidEndpointOptions = {
  endpoint: EndpointKey;
  captured: Readonly<CliHttpRequest>;
  response: ServerResponse;
  state: MutableServerState;
  sinkUrl: string;
};

type OllamaRequestOptions = {
  request: IncomingMessage;
  response: ServerResponse;
  state: MutableServerState;
  sinkUrl: string;
};

type WrapperPreloadConfigOptions = {
  logPath: string;
  preloadHref: string;
  ollamaPort: number;
  sinkPort: number;
  runOptions: Readonly<RunCliOptions>;
};

type ArmProcessTimeoutOptions = {
  child: ChildProcess;
  isDetached: boolean;
  timeoutMs: number;
  onTimeout: () => void;
};

type CreateRuntimeOptions = {
  workspace: Readonly<FixtureWorkspace>;
  options: Readonly<CreateCliFixtureOptions>;
  ollamaPort: number;
  sinkPort: number;
  sinkUrl: string;
  state: MutableServerState;
  sinkCounter: { count: number };
};

/** Builds preload socket target parsing and argument rewriting helpers. */
function _buildPreloadConnectHelpers(): string {
  return `
function parseConnectTarget(args) {
  const first = args[0];
  if (Array.isArray(first) && typeof first[0] === "object" && first[0] !== null) {
    return { host: first[0].host ?? first[0].path, port: first[0].port };
  }
  if (typeof first === "object" && first !== null) {
    return { host: first.host ?? first.path, port: first.port };
  }
  if (typeof first === "number" || (typeof first === "string" && !Number.isNaN(Number(first)))) {
    return { port: Number(first), host: typeof args[1] === "string" ? args[1] : "127.0.0.1" };
  }
  return { host: first, port: undefined };
}
function rewriteConnectArgs(targetPort, args) {
  const first = args[0];
  if (Array.isArray(first) && typeof first[0] === "object" && first[0] !== null) {
    const updated = { ...first[0], host: "127.0.0.1", port: targetPort, family: 4 };
    delete updated.lookup;
    const copied = [updated, first[1]];
    Object.getOwnPropertySymbols(first).forEach((sym) => { copied[sym] = first[sym]; });
    return [copied, ...args.slice(1)];
  }
  if (typeof first === "object" && first !== null) {
    const updated = { ...first, host: "127.0.0.1", port: targetPort, family: 4 };
    delete updated.lookup;
    return [updated, ...args.slice(1)];
  }
  if (typeof args[1] === "string") {
    return [targetPort, "127.0.0.1", ...args.slice(2)];
  }
  return [targetPort, "127.0.0.1", ...args.slice(1)];
}`;
}

/** Builds preload hooks remapping `127.0.0.1:11434` and allowing the sink. */
function _buildPreloadNetworkHooks(): string {
  return `
function installNetworkHooks(config) {
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function wrappedConnect(...args) {
    const { host, port } = parseConnectTarget(args);
    const normalizedHost = host === undefined ? "127.0.0.1" : String(host);
    if (Number(port) === 11434 && normalizedHost === "127.0.0.1") {
      if (typeof config.ollamaPort === "number") {
        return originalConnect.apply(this, rewriteConnectArgs(config.ollamaPort, args));
      }
      const refused = Object.assign(new Error("ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" });
      queueMicrotask(() => { this.destroy(refused); });
      return this;
    }
    if (typeof config.sinkPort === "number" && Number(port) === config.sinkPort && normalizedHost === "127.0.0.1") {
      return originalConnect.apply(this, args);
    }
    const blocked = Object.assign(new Error(\`Blocked outbound socket: \${normalizedHost}:\${port}\`), { code: "ECONNREFUSED" });
    queueMicrotask(() => { this.destroy(blocked); });
    return this;
  };
  tls.connect = function blockedTls() {
    throw Object.assign(new Error("Blocked outbound TLS in cliFixture."), { code: "ECONNREFUSED" });
  };
  dgram.createSocket = function blockedDgram() {
    throw Object.assign(new Error("Blocked outbound UDP in cliFixture."), { code: "EACCES" });
  };
}`;
}

/** Builds the preload spawn-argument normalizer helper source. */
function _buildPreloadSpawnNormalizer(): string {
  return `
function normalizeSpawnArgs(rawArgs) {
  const command = rawArgs[0];
  let args = [];
  let options = undefined;
  let restStart = 1;
  if (Array.isArray(rawArgs[1])) {
    args = rawArgs[1].map((item) => String(item));
    restStart = 2;
  }
  if (typeof rawArgs[restStart] === "object" && rawArgs[restStart] !== null && !Array.isArray(rawArgs[restStart])) {
    options = rawArgs[restStart];
    restStart += 1;
  }
  return { command, args, options, tail: rawArgs.slice(restStart) };
}`;
}

/** Builds preload `spawn`/`execFile` recording and forwarding hooks. */
function _buildPreloadSpawnHooks(): string {
  return `
function installSpawnHooks(emit, isNode, childHref) {
  ["spawn", "spawnSync", "execFile", "execFileSync"].forEach((name) => {
    const orig = childProcess[name];
    if (typeof orig !== "function") { return; }
    childProcess[name] = function wrappedSpawn(...rawArgs) {
      const { command, args, options, tail } = normalizeSpawnArgs(rawArgs);
      emit({ kind: "spawn", op: name, command: String(command), args, cwd: options?.cwd ? String(options.cwd) : process.cwd() });
      const already = args.some((item) => item.includes("cli-preload.mjs?cfg="));
      const forwarded = isNode(String(command)) && !already ? ["--import", childHref, ...args] : args;
      return options !== undefined ? orig.call(this, command, forwarded, options, ...tail) : orig.call(this, command, forwarded, ...tail);
    };
  });
}`;
}

/** Builds preload `exec` and `fork` recording and forwarding hooks. */
function _buildPreloadExecAndForkHooks(): string {
  return `
function installExecAndForkHooks(emit, selfExecPath, childHref) {
  ["exec", "execSync"].forEach((name) => {
    const orig = childProcess[name];
    if (typeof orig !== "function") { return; }
    childProcess[name] = function wrappedExec(command, ...rest) {
      const options = typeof rest[0] === "object" && rest[0] !== null ? rest[0] : undefined;
      emit({ kind: "spawn", op: name, command: String(command), args: [], cwd: options?.cwd ? String(options.cwd) : process.cwd() });
      return orig.call(this, command, ...rest);
    };
  });
  const origFork = childProcess.fork;
  childProcess.fork = function wrappedFork(modulePath, ...rest) {
    const args = Array.isArray(rest[0]) ? rest[0].map((item) => String(item)) : [];
    const options = Array.isArray(rest[0]) ? rest[1] : rest[0];
    emit({ kind: "spawn", op: "fork", command: selfExecPath, args: [String(modulePath), ...args], cwd: options?.cwd ? String(options.cwd) : process.cwd() });
    const nextOptions = { ...options, execArgv: ["--import", childHref, ...(options?.execArgv ?? [])] };
    return origFork.call(this, modulePath, args, nextOptions);
  };
}`;
}

/** Composes the preload process-spawn recording and child-forwarding source. */
function _buildPreloadProcessSource(): string {
  return `${_buildPreloadSpawnNormalizer()}
${_buildPreloadSpawnHooks()}
${_buildPreloadExecAndForkHooks()}
function installProcessHooks(emit, rawRealpathSync, selfExecPath, childHref) {
  const isNode = (cmd) => {
    if (typeof cmd !== "string" || cmd === "") { return false; }
    try { return rawRealpathSync(cmd) === selfExecPath; } catch { return false; }
  };
  installSpawnHooks(emit, isNode, childHref);
  installExecAndForkHooks(emit, selfExecPath, childHref);
}`;
}

/** Builds child fs hook simulating an unreadable extension on reload. */
function _buildPreloadExtensionReloadHook(): string {
  return `
function installExtensionReloadHook(config, rawExistsSync) {
  if (config.role !== "child" || typeof config.failMagpieReloadMarkerPath !== "string") {
    return;
  }
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function wrappedReadFileSync(filePath, ...rest) {
    const asString = typeof filePath === "string" ? filePath : filePath instanceof URL ? filePath.pathname : "";
    if (asString.replace(/\\\\/g, "/").endsWith("/extensions/magpieModelLock.ts") && rawExistsSync(config.failMagpieReloadMarkerPath)) {
      throw Object.assign(new Error("EACCES: permission denied reading magpieModelLock.ts"), { code: "EACCES" });
    }
    return origReadFileSync.call(this, filePath, ...rest);
  };
}`;
}

/** Builds the complete ESM preload script written into the disposable root. */
function _buildPreloadScriptSource(): string {
  return `import childProcess from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { resolve } from "node:path";
import tls from "node:tls";
${_buildPreloadConnectHelpers()}
${_buildPreloadNetworkHooks()}
${_buildPreloadProcessSource()}
${_buildPreloadExtensionReloadHook()}
const rawCfg = new URL(import.meta.url).searchParams.get("cfg");
const config = rawCfg ? JSON.parse(Buffer.from(rawCfg, "base64url").toString("utf8")) : undefined;
if (config !== undefined && typeof config.logPath === "string") {
  const rawOpenSync = fs.openSync.bind(fs);
  const rawWriteSync = fs.writeSync.bind(fs);
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const rawExistsSync = fs.existsSync.bind(fs);
  const selfExecPath = rawRealpathSync(process.execPath);
  const logFd = rawOpenSync(resolve(config.logPath), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
  const childUrl = new URL(String(config.preloadHref));
  childUrl.searchParams.set("cfg", Buffer.from(JSON.stringify({ ...config, role: "child" }), "utf8").toString("base64url"));
  const emit = (record) => {
    try { rawWriteSync(logFd, \`\${JSON.stringify({ ...record, role: config.role })}\\n\`); } catch {}
  };
  if (config.role === "wrapper") {
    if (config.availableMemoryMode === "undefined") {
      process.availableMemory = () => undefined;
    } else if (typeof config.availableMemoryBytes === "number") {
      const bytes = config.availableMemoryBytes;
      process.availableMemory = () => bytes;
    }
  }
  installExtensionReloadHook(config, rawExistsSync);
  installProcessHooks(emit, rawRealpathSync, selfExecPath, childUrl.href);
  installNetworkHooks(config);
  syncBuiltinESMExports();
}
`;
}

/** Reads an incoming HTTP request body into a UTF-8 string. */
function _readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

/** Parses a JSON request body when present, returning `undefined` if empty. */
function _parseJsonBody(
  rawBody: string,
): { ok: true; value: unknown } | { ok: false } {
  if (rawBody === "") {
    return { ok: true, value: undefined };
  }
  try {
    return { ok: true, value: JSON.parse(rawBody) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Checks that an object has exact keys and no extras. */
function _hasExactKeys(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    expectedKeys: readonly string[];
  }>,
): boolean {
  const keys = Object.keys(options.record);
  return (
    keys.length === options.expectedKeys.length &&
    options.expectedKeys.every((key) => {
      return Object.hasOwn(options.record, key);
    })
  );
}

/** Estimates local input tokens for a chat request body matching Magpie. */
export function estimateChatPayloadTokens(body: unknown): number {
  const record = RECORD_SCHEMA.safeParse(body);
  const serialized = JSON.stringify({
    messages: record.success ? record.data["messages"] : undefined,
    tools: record.success ? record.data["tools"] : undefined,
  });
  return Math.max(1, Math.ceil(Array.from(serialized).length / 4));
}

/** Builds the first assistant delta chunk for an OpenAI SSE chat stream. */
function _buildSseDeltaFrame(
  options: Readonly<{
    baseChunk: Readonly<Record<string, unknown>>;
    sse: Readonly<BuildSseChatFramesOptions>;
  }>,
): Record<string, unknown> {
  const delta: Record<string, unknown> = { role: "assistant" };
  if (options.sse.text !== undefined) {
    delta["content"] = options.sse.text;
  }
  if (options.sse.toolCall !== undefined) {
    delta["tool_calls"] = [
      {
        index: 0,
        id: options.sse.toolCall.id,
        type: "function",
        function: {
          name: options.sse.toolCall.name,
          arguments: options.sse.toolCall.argumentsJson,
        },
      },
    ];
  }
  const frame: Record<string, unknown> = {
    ...options.baseChunk,
    choices: [{ index: 0, delta, finish_reason: null }],
  };
  if (options.sse.includeNullIntermediateUsage === true) {
    frame["usage"] = null;
  }
  return frame;
}

/** Builds the finish_reason chunk for an OpenAI SSE chat stream. */
function _buildSseFinishFrame(
  options: Readonly<{
    baseChunk: Readonly<Record<string, unknown>>;
    sse: Readonly<BuildSseChatFramesOptions>;
    usagePlacement: "final-frame" | "inline" | "omit";
  }>,
): Record<string, unknown> {
  const finishReason =
    options.sse.finishReason ??
    (options.sse.toolCall !== undefined ? "tool_calls" : "stop");
  const choice: Record<string, unknown> = {
    index: 0,
    delta: {},
    finish_reason: finishReason,
  };
  if (options.sse.choiceUsage !== undefined) {
    choice["usage"] = options.sse.choiceUsage;
  }
  const frame: Record<string, unknown> = {
    ...options.baseChunk,
    choices: [choice],
  };
  if (options.usagePlacement === "inline" && options.sse.usage !== undefined) {
    frame["usage"] = options.sse.usage;
  } else if (options.sse.includeNullIntermediateUsage === true) {
    frame["usage"] = null;
  }
  return frame;
}

/** Builds formatted OpenAI SSE `data: ...` frames for controlled chat tests. */
export function buildSseChatFrames(
  options: Readonly<BuildSseChatFramesOptions> = {},
): string[] {
  const baseChunk = {
    id: "chatcmpl-cli-fixture",
    object: "chat.completion.chunk",
    created: 0,
    model: options.model ?? OBSERVED_MODEL_ID,
  };
  const usagePlacement = options.usagePlacement ?? "final-frame";
  const frames: string[] = [
    `data: ${JSON.stringify(_buildSseDeltaFrame({ baseChunk, sse: options }))}\n\n`,
    `data: ${JSON.stringify(_buildSseFinishFrame({ baseChunk, sse: options, usagePlacement }))}\n\n`,
  ];
  if (usagePlacement === "final-frame" && options.usage !== undefined) {
    const usageFrame = { ...baseChunk, choices: [], usage: options.usage };
    frames.push(`data: ${JSON.stringify(usageFrame)}\n\n`);
  }
  if (options.includeDone !== false) {
    frames.push("data: [DONE]\n\n");
  }
  return frames;
}

/** Creates an SSE `CliEndpointResponse` from `BuildSseChatFramesOptions`. */
export function createSseChatResponse(
  options: Readonly<BuildSseChatFramesOptions> = {},
): CliEndpointResponse {
  return {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
    body: buildSseChatFrames(options).join(""),
  };
}

/** Computes realistic input token counts from `{ messages, tools }`. */
function _computeChatUsage(body: unknown): ChatUsage {
  const promptTokens = estimateChatPayloadTokens(body);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: 2,
    total_tokens: promptTokens + 2,
  };
}

/** Writes an OpenAI-compatible non-streaming JSON chat completion response. */
function _writeJsonChatResponse(
  options: Readonly<{
    response: ServerResponse;
    replyText: string;
    usage: Readonly<ChatUsage>;
  }>,
): void {
  options.response.writeHead(200, { "content-type": "application/json" });
  options.response.end(
    JSON.stringify({
      id: "chatcmpl-cli-fixture",
      object: "chat.completion",
      created: 0,
      model: OBSERVED_MODEL_ID,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: options.replyText },
          finish_reason: "stop",
        },
      ],
      usage: options.usage,
    }),
  );
}

/** Writes an OpenAI-compatible SSE chat completion stream with final usage. */
function _writeSseChatResponse(
  options: Readonly<{
    response: ServerResponse;
    replyText: string;
    usage: Readonly<ChatUsage>;
  }>,
): void {
  const baseChunk = {
    id: "chatcmpl-cli-fixture",
    object: "chat.completion.chunk",
    created: 0,
    model: OBSERVED_MODEL_ID,
  };
  options.response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  options.response.write(
    `data: ${JSON.stringify({
      ...baseChunk,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: options.replyText },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  options.response.write(
    `data: ${JSON.stringify({
      ...baseChunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: options.usage,
    })}\n\n`,
  );
  options.response.end("data: [DONE]\n\n");
}

/** Writes an OpenAI-compatible JSON or SSE chat completion response. */
function _writeDefaultChatResponse(
  options: Readonly<{
    response: ServerResponse;
    body: unknown;
    replyText: string;
  }>,
): void {
  const usage = _computeChatUsage(options.body);
  const record = RECORD_SCHEMA.safeParse(options.body);
  if (record.success && record.data["stream"] === false) {
    _writeJsonChatResponse({
      response: options.response,
      replyText: options.replyText,
      usage,
    });
    return;
  }
  _writeSseChatResponse({
    response: options.response,
    replyText: options.replyText,
    usage,
  });
}

/** Waits for `delayMs`, cancelling immediately if `response` closes early. */
function _waitResponseDelay(
  options: Readonly<{ response: ServerResponse; delayMs: number }>,
): Promise<void> {
  return new Promise((resolvePromise) => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      options.response.removeListener("close", onClose);
      resolvePromise();
    }, options.delayMs);
    timer.unref?.();
    options.response.once("close", onClose);
  });
}

/** Writes a scripted `CliEndpointResponse` with optional delay. */
async function _writeCustomResponse(
  options: Readonly<{
    response: ServerResponse;
    custom: Readonly<CliEndpointResponse>;
  }>,
): Promise<void> {
  const { response, custom } = options;
  if (custom.delayMs !== undefined && custom.delayMs > 0) {
    await _waitResponseDelay({ response, delayMs: custom.delayMs });
  }
  if (response.destroyed || response.writableEnded) {
    return;
  }
  if (custom.stream !== undefined) {
    await custom.stream(response);
    return;
  }
  const isObjectBody = typeof custom.body === "object" && custom.body !== null;
  const headers: Record<string, string> = isObjectBody
    ? { "content-type": "application/json", ...custom.headers }
    : { ...custom.headers };
  response.writeHead(custom.status, headers);
  if (custom.body === undefined) {
    response.end();
    return;
  }
  response.end(isObjectBody ? JSON.stringify(custom.body) : custom.body);
}

/** Validates request method and body and returns a matched endpoint key. */
function _matchValidEndpoint(
  captured: Readonly<CliHttpRequest>,
): EndpointKey | undefined {
  if (captured.method === "GET" && captured.path === "/api/tags") {
    return captured.rawBody === "" ? "tags" : undefined;
  }
  if (captured.method === "GET" && captured.path === "/api/ps") {
    return captured.rawBody === "" ? "ps" : undefined;
  }
  if (captured.method === "POST" && captured.path === "/api/show") {
    const parsed = RECORD_SCHEMA.safeParse(captured.body);
    return parsed.success &&
      _hasExactKeys({ record: parsed.data, expectedKeys: ["model"] }) &&
      parsed.data["model"] === OBSERVED_MODEL_ID
      ? "show"
      : undefined;
  }
  if (captured.method === "POST" && captured.path === "/api/generate") {
    const parsed = RECORD_SCHEMA.safeParse(captured.body);
    return parsed.success &&
      _hasExactKeys({
        record: parsed.data,
        expectedKeys: ["model", "stream", "keep_alive"],
      }) &&
      parsed.data["model"] === OBSERVED_MODEL_ID &&
      parsed.data["stream"] === false &&
      parsed.data["keep_alive"] === "10m"
      ? "generate"
      : undefined;
  }
  if (captured.method === "POST" && captured.path === "/v1/chat/completions") {
    return RECORD_SCHEMA.safeParse(captured.body).success ? "chat" : undefined;
  }
  return undefined;
}

/** Builds the default response for one of the four Ollama control endpoints. */
function _buildDefaultControlResponse(
  options: Readonly<{
    endpoint: Exclude<EndpointKey, "chat">;
    state: MutableServerState;
  }>,
): CliEndpointResponse {
  const { endpoint, state } = options;
  if (endpoint === "tags") {
    return { status: 200, body: createObservedTagsPayload() };
  }
  if (endpoint === "show") {
    return { status: 200, body: createObservedShowPayload() };
  }
  if (endpoint === "ps") {
    const models = state.isLoaded
      ? [
          createSyntheticResidentRow({
            expires_at: new Date(state.expiresAtMs).toISOString(),
          }),
        ]
      : [];
    return { status: 200, body: createSyntheticPsPayload(models) };
  }
  state.isLoaded = true;
  state.expiresAtMs = Date.now() + RENEWED_LEASE_MS;
  return {
    status: 200,
    body: createSyntheticAcquirePayload({
      created_at: new Date().toISOString(),
    }),
  };
}

/** Dispatches a validated request to an endpoint override or default reply. */
async function _dispatchValidEndpoint(
  options: Readonly<DispatchValidEndpointOptions>,
): Promise<void> {
  const { endpoint, captured, response, state, sinkUrl } = options;
  if (endpoint === "chat") {
    state.chatRequests.push(captured);
  } else {
    state.requests.push(captured);
  }
  const callIndex = state.callCounts[endpoint];
  state.callCounts[endpoint] = callIndex + 1;
  const override = await state.handlers[endpoint]?.(captured, {
    sinkUrl,
    callIndex,
  });
  if (override !== undefined) {
    await _writeCustomResponse({ response, custom: override });
    return;
  }
  if (endpoint === "chat") {
    _writeDefaultChatResponse({
      response,
      body: captured.body,
      replyText: state.replyText,
    });
    return;
  }
  await _writeCustomResponse({
    response,
    custom: _buildDefaultControlResponse({ endpoint, state }),
  });
}

/** Handles one HTTP request on the fixture's primary fake Ollama server. */
async function _onOllamaRequest(
  options: Readonly<OllamaRequestOptions>,
): Promise<void> {
  const rawBody = await _readRequestBody(options.request);
  const parsedBody = _parseJsonBody(rawBody);
  const captured: CliHttpRequest = {
    method: options.request.method ?? "GET",
    path: options.request.url ?? "/",
    rawBody,
    body: parsedBody.ok ? parsedBody.value : rawBody,
  };
  const endpoint = parsedBody.ok ? _matchValidEndpoint(captured) : undefined;
  if (endpoint === undefined) {
    options.state.unexpectedRequests.push(captured);
    options.state.requests.push(captured);
    options.response.writeHead(400, { "content-type": "application/json" });
    options.response.end(JSON.stringify({ error: "unexpected request" }));
    return;
  }
  await _dispatchValidEndpoint({
    endpoint,
    captured,
    response: options.response,
    state: options.state,
    sinkUrl: options.sinkUrl,
  });
}

/** Binds an HTTP server to `127.0.0.1` on an ephemeral port. */
async function _listenLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Loopback test server failed to bind a TCP port.");
  }
  return address.port;
}

/** Closes an HTTP server, stopping accepts before dropping open sockets. */
function _closeServer(server: Server): Promise<void> {
  const closing = new Promise<void>((resolvePromise) => {
    server.close(() => {
      resolvePromise();
    });
  });
  server.closeAllConnections?.();
  return closing;
}

/** Reads and validates spawn records logged by the preload script. */
async function _readSpawnRecords(logPath: string): Promise<CliSpawnRecord[]> {
  const raw = await readFile(logPath, "utf8").catch(() => {
    return "";
  });
  return raw
    .split("\n")
    .filter((line) => {
      return line.trim() !== "";
    })
    .flatMap((line) => {
      const parsedJson = _parseJsonBody(line);
      if (!parsedJson.ok) {
        return [];
      }
      const parsed = SPAWN_RECORD_SCHEMA.safeParse(parsedJson.value);
      if (!parsed.success) {
        return [];
      }
      const { role, op, command, args, cwd } = parsed.data;
      return [{ role, op, command, args, cwd }];
    });
}

/** Builds the `--import` URL encoding the preload configuration. */
function _buildPreloadHref(config: Readonly<PreloadConfig>): string {
  const url = new URL(config.preloadHref);
  url.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(config), "utf8").toString("base64url"),
  );
  return url.href;
}

/** Signals a detached POSIX process group or falls back to `child.kill()`. */
function _signalProcessGroup(
  options: Readonly<{
    child: ChildProcess;
    signal: NodeJS.Signals;
    isDetached: boolean;
  }>,
): void {
  const { child, signal, isDetached } = options;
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

/** Attaches bounded `SIGTERM` then `SIGKILL` process-group timeout cleanup. */
function _armProcessTimeout(
  options: Readonly<ArmProcessTimeoutOptions>,
): () => void {
  let killTimer: NodeJS.Timeout | undefined;
  const timeoutTimer = setTimeout(() => {
    options.onTimeout();
    _signalProcessGroup({
      child: options.child,
      signal: "SIGTERM",
      isDetached: options.isDetached,
    });
    killTimer = setTimeout(() => {
      _signalProcessGroup({
        child: options.child,
        signal: "SIGKILL",
        isDetached: options.isDetached,
      });
      options.child.stdin?.destroy();
      options.child.stdout?.destroy();
      options.child.stderr?.destroy();
    }, 2000);
    killTimer.unref?.();
  }, options.timeoutMs);
  timeoutTimer.unref?.();
  return () => {
    clearTimeout(timeoutTimer);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
  };
}

/** Attaches stdio capture and exit listeners to a spawned child process. */
function _awaitSpawnOutcome(
  options: Readonly<{
    child: ChildProcess;
    clearTimers: () => void;
    hasTimedOut: () => boolean;
  }>,
): Promise<SpawnProcessOutcome> {
  const { child, clearTimers, hasTimedOut } = options;
  return new Promise((resolvePromise, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimers();
      resolvePromise({
        code,
        signal,
        timedOut: hasTimedOut(),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/** Runs an async Node child process with bounded timeout and forced cleanup. */
function _runNodeProcess(
  options: Readonly<SpawnProcessOptions>,
): Promise<SpawnProcessOutcome> {
  const isDetached = process.platform !== "win32";
  const child = spawn(process.execPath, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    detached: isDetached,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let timedOut = false;
  const clearTimers = _armProcessTimeout({
    child,
    isDetached,
    timeoutMs: options.timeoutMs,
    onTimeout: () => {
      timedOut = true;
    },
  });
  child.stdin.on("error", () => {});
  const outcomePromise = _awaitSpawnOutcome({
    child,
    clearTimers,
    hasTimedOut: () => {
      return timedOut;
    },
  });
  child.stdin.end(options.input ?? "");
  return outcomePromise;
}

/** Creates an empty call-count map for the server's five endpoints. */
function _createEmptyCallCounts(): MutableServerState["callCounts"] {
  return { tags: 0, show: 0, ps: 0, generate: 0, chat: 0 };
}

/** Resets server counters and optional resident state for a clean run. */
function _resetServerState(
  options: Readonly<{
    state: MutableServerState;
    initialResident: "warm" | "cold";
    handlers: Readonly<CliServerHandlers>;
  }>,
): void {
  const { state, initialResident, handlers } = options;
  state.isLoaded = initialResident === "warm";
  state.expiresAtMs = Date.now() + DEFAULT_WARM_LEASE_MS;
  state.handlers = handlers;
  state.requests = [];
  state.chatRequests = [];
  state.unexpectedRequests = [];
  state.callCounts = _createEmptyCallCounts();
}

/** Builds the wrapper preload configuration for one execution. */
function _buildWrapperPreloadConfig(
  options: Readonly<WrapperPreloadConfigOptions>,
): PreloadConfig {
  const { runOptions } = options;
  const memoryUnavailable = runOptions.availableMemoryBytes === "unavailable";
  return {
    logPath: options.logPath,
    role: "wrapper",
    preloadHref: options.preloadHref,
    ollamaPort:
      runOptions.ollamaUnavailable === true ? undefined : options.ollamaPort,
    sinkPort: options.sinkPort,
    availableMemoryMode: memoryUnavailable ? "undefined" : "bytes",
    availableMemoryBytes: memoryUnavailable
      ? undefined
      : (runOptions.availableMemoryBytes ?? DEFAULT_AVAILABLE_MEMORY_BYTES),
  };
}

/** Builds the child environment for one Magpie CLI run. */
function _buildCliRunEnv(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    envOverrides: Readonly<Record<string, string | undefined>> | undefined;
  }>,
): Record<string, string | undefined> {
  return {
    PATH: process.env["PATH"],
    HOME: options.runtime.home,
    USERPROFILE: options.runtime.home,
    MAGPIE_HOME: options.runtime.birdHome,
    ...options.envOverrides,
  };
}

/** Executes one controlled Magpie CLI run against `runtime`. */
async function _executeCliRun(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    runOptions: Readonly<RunCliOptions>;
  }>,
): Promise<RunCliResult> {
  const { runtime, runOptions } = options;
  const logPath = join(runtime.root, `spawns-${runtime.nextRunId()}.jsonl`);
  await writeFile(logPath, "", "utf8");
  runtime.resetSinkHits();
  _resetServerState({
    state: runtime.state,
    initialResident:
      runOptions.initialResident ?? runtime.defaultInitialResident,
    handlers: runOptions.handlers ?? runtime.defaultHandlers,
  });
  const importHref = _buildPreloadHref(
    _buildWrapperPreloadConfig({
      logPath,
      preloadHref: runtime.preloadHref,
      ollamaPort: runtime.ollamaPort,
      sinkPort: runtime.sinkPort,
      runOptions,
    }),
  );
  const outcome = await _runNodeProcess({
    args: ["--import", importHref, MAGPIE_MAIN_PATH, ...runOptions.args],
    cwd: runtime.project,
    env: _buildCliRunEnv({ runtime, envOverrides: runOptions.env }),
    input: runOptions.input,
    timeoutMs: runOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  const spawns = await _readSpawnRecords(logPath);
  return {
    ...outcome,
    spawns,
    requests: [...runtime.state.requests],
    chatRequests: [...runtime.state.chatRequests],
    unexpectedRequests: [...runtime.state.unexpectedRequests],
    sinkHits: runtime.getSinkHits(),
  };
}

/** Builds the wrapper preload configuration for the positive sink probe. */
function _buildSinkControlPreloadHref(
  options: Readonly<{ runtime: Readonly<FixtureRuntime>; logPath: string }>,
): string {
  const { runtime, logPath } = options;
  return _buildPreloadHref({
    logPath,
    role: "wrapper",
    preloadHref: runtime.preloadHref,
    ollamaPort: runtime.ollamaPort,
    sinkPort: runtime.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: DEFAULT_AVAILABLE_MEMORY_BYTES,
  });
}

const SINK_PROBE_SCRIPT =
  'const res = await fetch("http://127.0.0.1:11434/api/tags", { redirect: "follow" }); if (!res.ok) { process.exitCode = 1; }';

/** Installs the temporary 302 redirect handler for the sink control probe. */
function _installSinkRedirectHandler(runtime: Readonly<FixtureRuntime>): void {
  runtime.resetSinkHits();
  _resetServerState({
    state: runtime.state,
    initialResident: runtime.defaultInitialResident,
    handlers: {
      tags: (_request, context) => {
        return {
          status: 302,
          headers: { location: `${context.sinkUrl}/positive-control` },
        };
      },
    },
  });
}

/** Runs an independent redirect-following probe to prove sink reachability. */
async function _verifySinkControl(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    resetFixture: () => void;
  }>,
): Promise<number> {
  const { runtime, resetFixture } = options;
  const logPath = join(
    runtime.root,
    `sink-control-${runtime.nextRunId()}.jsonl`,
  );
  await writeFile(logPath, "", "utf8");
  _installSinkRedirectHandler(runtime);
  try {
    const outcome = await _runNodeProcess({
      args: [
        "--import",
        _buildSinkControlPreloadHref({ runtime, logPath }),
        "--input-type=module",
        "--eval",
        SINK_PROBE_SCRIPT,
      ],
      cwd: runtime.project,
      env: { PATH: process.env["PATH"], HOME: runtime.home },
      input: "",
      timeoutMs: 10_000,
    });
    if (outcome.code !== 0) {
      throw new Error(
        `Positive sink control failed (code=${String(outcome.code)}): ${outcome.stderr}`,
      );
    }
    return runtime.getSinkHits();
  } finally {
    resetFixture();
  }
}

/** Creates and binds the fixture's primary fake Ollama HTTP server. */
async function _startOllamaServer(
  options: Readonly<{ state: MutableServerState; sinkUrl: string }>,
): Promise<{ server: Server; port: number }> {
  const { state, sinkUrl } = options;
  const server = createServer((request, response) => {
    void _onOllamaRequest({ request, response, state, sinkUrl }).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(500);
        response.end("internal error");
      } else if (!response.destroyed) {
        response.destroy();
      }
    });
  });
  const port = await _listenLoopback(server);
  return { server, port };
}

/** Creates and binds the independent loopback redirect sink server. */
async function _startSinkServer(onHit: () => void): Promise<{
  server: Server;
  port: number;
  url: string;
}> {
  const server = createServer((_request, response) => {
    onHit();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ sinkReached: true }));
  });
  const port = await _listenLoopback(server);
  return { server, port, url: `http://127.0.0.1:${port}` };
}

/** Creates initial mutable server state for a new fixture instance. */
function _createInitialServerState(
  options: Readonly<CreateCliFixtureOptions>,
): MutableServerState {
  const initialResident = options.initialResident ?? "warm";
  return {
    isLoaded: initialResident === "warm",
    expiresAtMs: Date.now() + DEFAULT_WARM_LEASE_MS,
    replyText: options.replyText ?? "OK",
    handlers: options.handlers ?? {},
    requests: [],
    chatRequests: [],
    unexpectedRequests: [],
    callCounts: _createEmptyCallCounts(),
  };
}

/** Assembles the public `CliFixture` handle from its bound runtime state. */
function _buildCliFixtureHandle(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    ollamaServer: Server;
    sinkServer: Server;
  }>,
): CliFixture {
  const { runtime, ollamaServer, sinkServer } = options;
  const reset = (initialResident?: "warm" | "cold"): void => {
    runtime.resetSinkHits();
    _resetServerState({
      state: runtime.state,
      initialResident: initialResident ?? runtime.defaultInitialResident,
      handlers: runtime.defaultHandlers,
    });
  };
  return {
    root: runtime.root,
    project: runtime.project,
    home: runtime.home,
    birdHome: runtime.birdHome,
    ollamaPort: runtime.ollamaPort,
    sinkPort: runtime.sinkPort,
    sinkUrl: runtime.sinkUrl,
    runCli: (runOptions) => {
      return _executeCliRun({ runtime, runOptions });
    },
    verifySinkReachable: () => {
      return _verifySinkControl({
        runtime,
        resetFixture: () => {
          reset();
        },
      });
    },
    reset,
    close: async () => {
      await Promise.all([_closeServer(ollamaServer), _closeServer(sinkServer)]);
      await rm(runtime.root, { recursive: true, force: true });
    },
  };
}

/** Prepares the disposable directories and preload script for a fixture. */
async function _createFixtureWorkspace(): Promise<FixtureWorkspace> {
  const root = await mkdtemp(join(tmpdir(), "magpie-cli-fixture-"));
  try {
    const project = join(root, "project");
    const home = join(root, "home");
    const birdHome = join(home, ".magpie");
    const preloadPath = join(root, "cli-preload.mjs");
    await Promise.all([
      mkdir(project, { recursive: true }),
      mkdir(home, { recursive: true }),
      writeFile(preloadPath, _buildPreloadScriptSource(), "utf8"),
    ]);
    return {
      root,
      project,
      home,
      birdHome,
      preloadHref: pathToFileURL(preloadPath).href,
    };
  } catch (error: unknown) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** Assembles the internal `FixtureRuntime` state for one fixture instance. */
function _createFixtureRuntime(
  params: Readonly<CreateRuntimeOptions>,
): FixtureRuntime {
  let runCounter = 0;
  return {
    ...params.workspace,
    defaultInitialResident: params.options.initialResident ?? "warm",
    defaultHandlers: params.options.handlers ?? {},
    ollamaPort: params.ollamaPort,
    sinkPort: params.sinkPort,
    sinkUrl: params.sinkUrl,
    state: params.state,
    getSinkHits: () => {
      return params.sinkCounter.count;
    },
    resetSinkHits: () => {
      params.sinkCounter.count = 0;
    },
    nextRunId: () => {
      runCounter += 1;
      return runCounter;
    },
  };
}

/** Encodes a working directory matching pi 1.8.0's session-dir naming. */
export function encodeSessionCwd(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]/, "");
  return `--${stripped.replace(/[/\\:]/g, "-")}--`;
}

/** Parses non-empty JSONL stdout lines into records. */
export function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((line) => {
      return line.trim() !== "";
    })
    .map((line) => {
      return JSON.parse(line) as Record<string, unknown>;
    });
}

/** Returns the final assistant `message_end` payload from JSON/RPC events. */
export function findFinalAssistantMessage(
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

/** Reads every persisted `.jsonl` session record for `fixture.project`. */
export async function readPersistedSessionRecords(
  fixture: Readonly<CliFixture>,
): Promise<Array<Record<string, unknown>>> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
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
    return parseJsonLines(content);
  });
}

/** Writes the `/probe-reload` extension into `root` and returns its path. */
export async function writeReloadProbeExtension(root: string): Promise<string> {
  const reloadExtPath = join(root, "reload-ext.mjs");
  await writeFile(
    reloadExtPath,
    `export default function (pi) {\n  pi.registerCommand("probe-reload", {\n    description: "trigger reload",\n    handler: async (_args, ctx) => { await ctx.reload(); },\n  });\n}\n`,
    "utf8",
  );
  return reloadExtPath;
}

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

type WaitFromListOptions<TValue> = {
  items: readonly TValue[];
  waiters: Array<RpcWaiter<TValue>>;
  predicate: (value: TValue) => boolean;
  fromIndex: number;
  timeoutMs: number;
  label: string;
  getStderr: () => string;
};

let rpcSpawnCounter = 0;

/** Builds the preload import URL for one managed RPC child process. */
async function _buildRpcPreloadHref(
  options: Readonly<StartRpcOptions>,
): Promise<string> {
  const { fixture } = options;
  rpcSpawnCounter += 1;
  const preloadHref = pathToFileURL(join(fixture.root, "cli-preload.mjs")).href;
  const logPath = join(fixture.root, `rpc-spawns-${rpcSpawnCounter}.jsonl`);
  await writeFile(logPath, "", "utf8");
  return _buildPreloadHref({
    logPath,
    role: "wrapper",
    preloadHref,
    ollamaPort: fixture.ollamaPort,
    sinkPort: fixture.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: DEFAULT_AVAILABLE_MEMORY_BYTES,
    failMagpieReloadMarkerPath: options.failMagpieReloadMarkerPath,
  });
}

/** Spawns Magpie in `--mode rpc` inside its own POSIX process group. */
async function _spawnRpcChild(
  options: Readonly<StartRpcOptions>,
): Promise<{ child: ChildProcess; isDetached: boolean }> {
  const { fixture } = options;
  const importHref = await _buildRpcPreloadHref(options);
  const isDetached = process.platform !== "win32";
  const child = spawn(
    process.execPath,
    [
      "--import",
      importHref,
      MAGPIE_MAIN_PATH,
      "--mode",
      "rpc",
      ...(options.extraArgs ?? []),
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

/** Resolves matching RPC waiters and returns the remaining list. */
function _notifyRpcWaiters<TValue>(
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

/** Dispatches one parsed RPC JSONL line to response, event, and status. */
function _onRpcStdoutLine(
  options: Readonly<{ state: RpcDriverState; rawLine: string }>,
): void {
  const { state, rawLine } = options;
  const line = rawLine.trim();
  if (line === "") {
    return;
  }
  state.stdoutLines.push(line);
  const parsedJson = _parseJsonBody(line);
  if (!parsedJson.ok || typeof parsedJson.value !== "object") {
    return;
  }
  const parsed = parsedJson.value as RpcDriverEvent;
  state.events.push(parsed);
  state.eventWaiters = _notifyRpcWaiters({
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
    state.statusWaiters = _notifyRpcWaiters({
      waiters: state.statusWaiters,
      value: text,
    });
  }
}

/** Waits for an existing or future matching RPC event/status with timeout. */
function _waitFromRpcList<TValue>(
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

/** Sends one JSON-RPC command line and awaits its correlated response. */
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
    }, DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    state.responseWaiters.set(id, (response) => {
      clearTimeout(timer);
      resolveCmd(response);
    });
    state.child.stdin?.write(`${JSON.stringify(command)}\n`);
  });
}

/** Creates initial mutable tracking state for a spawned RPC driver. */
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

/** Attaches stdout JSONL framing and stderr capture listeners to the child. */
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

/** Closes stdin and terminates the POSIX process group if shutdown stalls. */
async function _closeRpcDriver(
  state: Readonly<RpcDriverState>,
): Promise<{ code: number | null; stderr: string }> {
  state.child.stdin?.end();
  const clearTimers = _armProcessTimeout({
    child: state.child,
    isDetached: state.isDetached,
    timeoutMs: 8_000,
    onTimeout: () => {},
  });
  try {
    return await state.exitPromise;
  } finally {
    clearTimers();
  }
}

/** Creates `waitForEvent` and `waitForStatus` bound to `state`. */
function _createRpcWaitMethods(
  state: RpcDriverState,
): Pick<RpcSessionDriver, "waitForEvent" | "waitForStatus"> {
  const getStderr = (): string => {
    return state.stderr;
  };
  return {
    waitForEvent: ({ predicate, fromIndex = 0, timeoutMs = 20_000 }) => {
      return _waitFromRpcList({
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
      return _waitFromRpcList({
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

/** Builds the public `RpcSessionDriver` facade over `state`. */
function _buildRpcDriverFacade(state: RpcDriverState): RpcSessionDriver {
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

/**
 * Starts a real Magpie `--mode rpc` child against `fixture` with POSIX
 * process-group timeout teardown and shared JSONL event/status readers.
 */
export async function startRpcDriver(
  options: Readonly<StartRpcOptions>,
): Promise<RpcSessionDriver> {
  const spawned = await _spawnRpcChild(options);
  const state = _createRpcDriverState(spawned);
  _attachRpcListeners(state);
  return _buildRpcDriverFacade(state);
}

/**
 * Creates a disposable Magpie-only real-CLI fixture with a loopback fake
 * Ollama server, an independent redirect sink server, and a socket-remapping
 * Node preload.
 */
export async function createCliFixture(
  options: Readonly<CreateCliFixtureOptions> = {},
): Promise<CliFixture> {
  const workspace = await _createFixtureWorkspace();
  const sinkCounter = { count: 0 };
  let sinkServer: Server | undefined;
  let ollamaServer: Server | undefined;
  try {
    const sink = await _startSinkServer(() => {
      sinkCounter.count += 1;
    });
    sinkServer = sink.server;
    const state = _createInitialServerState(options);
    const ollama = await _startOllamaServer({ state, sinkUrl: sink.url });
    ollamaServer = ollama.server;
    const runtime = _createFixtureRuntime({
      workspace,
      options,
      ollamaPort: ollama.port,
      sinkPort: sink.port,
      sinkUrl: sink.url,
      state,
      sinkCounter,
    });
    return _buildCliFixtureHandle({
      runtime,
      ollamaServer: ollama.server,
      sinkServer: sink.server,
    });
  } catch (error: unknown) {
    await Promise.all([
      ollamaServer ? _closeServer(ollamaServer) : Promise.resolve(),
      sinkServer ? _closeServer(sinkServer) : Promise.resolve(),
    ]);
    await rm(workspace.root, { recursive: true, force: true });
    throw error;
  }
}
