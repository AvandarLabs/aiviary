import { timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type {
  ClientRequest,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { assertWire, OMITTED_REQUEST_FIELDS } from "../baseline/baseline.ts";

const DEFAULT_OLLAMA_PORT = 11434 as const;
const DEFAULT_DRAIN_TIMEOUT_MS = 600_000 as const;
const TAGS_TIMEOUT_MS = 5_000 as const;
const MAX_CHAT_BODY_BYTES = 16 * 1024 * 1024;
const MAX_TAGS_BODY_BYTES = 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;
const ALLOWED_TAG_NAMES = new Set([
  PINNED_MODEL_ID,
  `${PINNED_MODEL_ID}:latest`,
]);
const ALLOWED_HOST_HEADER_RE =
  /^(?:localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)(?::[0-9]{1,5})?$/i;

/** Request header name carrying the per-slot secret token for TCP relay auth. */
export const RELAY_AUTH_TOKEN_HEADER = "x-magpie-relay-token" as const;

const MIN_AUTH_TOKEN_LENGTH = 32;
const ALLOWED_LISTEN_HOSTS = new Set(["127.0.0.1", "0.0.0.0"]);

const FORBIDDEN_REQUEST_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "x-forwarded-host",
  "x-forwarded-for",
  "x-forwarded-proto",
  "forwarded",
  "x-upstream",
  "x-ollama-host",
  "x-real-ip",
  "x-original-url",
  "x-rewrite-url",
  "via",
  "x-host",
]);

const WS_RE = /[ \t\r\n]*/y;
const JSON_STRING_RE = /"(?:[^"\\]|\\.)*"/y;
const JSON_PRIMITIVE_RE =
  /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

const ALLOWED_SOCKET_MODES = new Set([0o600, 0o660]);
const IPV6_ULA_RE = /^f[cd][0-9a-f]{2}:/i;

const LATER_TURN_MESSAGE_SCHEMA = z.strictObject({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.unknown().optional(),
  tool_calls: z.unknown().optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
  refusal: z.unknown().optional(),
  reasoning: z.unknown().optional(),
  reasoning_content: z.unknown().optional(),
  reasoning_text: z.unknown().optional(),
  reasoning_details: z.unknown().optional(),
});

const LATER_TURN_TOOL_SCHEMA = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({
    name: z.string().min(1),
    description: z.string(),
    parameters: z.unknown(),
  }),
});

const LATER_TURN_REQUEST_SCHEMA = z.strictObject({
  model: z.literal(PINNED_MODEL_ID),
  stream: z.boolean(),
  stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  store: z.literal(false).optional(),
  max_tokens: z.number().int().min(1).max(32768).optional(),
  messages: z.array(LATER_TURN_MESSAGE_SCHEMA).min(1),
  tools: z.array(LATER_TURN_TOOL_SCHEMA).optional(),
});

const UPSTREAM_TAGS_SCHEMA = z.looseObject({
  models: z.array(z.looseObject({ name: z.string().min(1) })),
});

/** Resolved, validated local upstream target pinned at preflight. */
export type PinnedLocalUpstream = {
  readonly address: string;
  readonly family: 4 | 6;
  readonly port: number;
  readonly hostHeader: string;
};

/** Injectable DNS lookup function used by `resolveLocalUpstream` in tests. */
export type LocalLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

/** Options accepted by `resolveLocalUpstream`. */
export type ResolveLocalUpstreamOptions = {
  lookup?: LocalLookupFn;
};

/** Typed notification emitted when an approved chat request starts forwarding. */
export type RelayRequestStartEvent = {
  readonly requestOrdinal: number;
  readonly body: Uint8Array;
  readonly isInitial: boolean;
};

/** Typed notification emitted for each upstream chat response chunk observed. */
export type RelayRequestByteEvent = {
  readonly requestOrdinal: number;
  readonly chunk: Uint8Array;
  readonly delivered: boolean;
};

/** Typed notification emitted once when an upstream chat request terminates. */
export type RelayRequestEndEvent = {
  readonly requestOrdinal: number;
  readonly statusCode: number;
  readonly interrupted: boolean;
  readonly drained: boolean;
  readonly drainFailed: boolean;
  readonly error: boolean;
};

/** Permitted POSIX modes for the supervisor-owned per-slot Unix socket. */
export type RelaySocketMode = 0o600 | 0o660;

/** Configuration options for `startRelay`. */
export type StartRelayOptions = {
  upstream: URL;
  arm: Arm;
  begin: (body: Uint8Array) => void;
  observe: (chunk: Uint8Array) => void;
  onRequestStart?: (event: Readonly<RelayRequestStartEvent>) => void;
  onRequestBytes?: (event: Readonly<RelayRequestByteEvent>) => void;
  onRequestEnd?: (event: Readonly<RelayRequestEndEvent>) => void;
  socketPath?: string;
  socketMode?: RelaySocketMode;
  listenHost?: "127.0.0.1" | "0.0.0.0";
  listenPort?: number;
  authToken?: string;
  packageDir?: string;
  cwd?: string;
  root?: string;
  drainTimeoutMs?: number;
  lookup?: LocalLookupFn;
  validateInitialRequest?: (request: unknown) => void;
};

/** Supervised Ollama relay handle returned by `startRelay`. */
export type Relay = {
  readonly url: URL | undefined;
  readonly socketPath: string | undefined;
  readonly authToken: string | undefined;
  readonly upstreamHost: string;
  readonly upstreamPort: number;
  cutDelivery: () => void;
  drain: () => Promise<void>;
  close: () => Promise<void>;
  isDeliveryCut: () => boolean;
};

type ActiveChatState = {
  requestOrdinal: number;
  upstreamReq: ClientRequest;
  upstreamRes: IncomingMessage | undefined;
  donePromise: Promise<void>;
  onCut: () => void;
  onDrainTimeout: () => void;
};

type RelayState = {
  pinned: PinnedLocalUpstream;
  options: Readonly<StartRelayOptions>;
  server: Server;
  socketPath: string | undefined;
  authToken: string | undefined;
  clientSockets: Set<Socket>;
  activeChat: ActiveChatState | undefined;
  chatClaimed: boolean;
  completedChatCount: number;
  nextRequestOrdinal: number;
  deliveryCut: boolean;
  closed: boolean;
  revokePromise: Promise<void> | undefined;
};

/** Returns true iff an IPv4 address belongs to loopback or local RFC1918 space. */
function _isAllowedLocalIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => {
    return Number(part);
  });
  if (
    parts.length !== 4 ||
    parts.some((octet) => {
      return Number.isNaN(octet);
    })
  ) {
    return false;
  }
  const [first, second] = parts;
  if (first === 127 || first === 10) {
    return true;
  }
  if (first === 172 && second !== undefined && second >= 16 && second <= 31) {
    return true;
  }
  return first === 192 && second === 168;
}

/** Returns true iff an IPv4 or IPv6 address is strictly local (never public). */
function _isAllowedLocalIp(address: string): boolean {
  const lower = address.toLowerCase();
  const version = isIP(lower);
  if (version === 4) {
    return _isAllowedLocalIpv4(lower);
  }
  if (version !== 6) {
    return false;
  }
  if (lower.startsWith("::ffff:")) {
    return _isAllowedLocalIpv4(lower.slice(7));
  }
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return IPV6_ULA_RE.test(lower);
}

/** Default DNS resolver returning all A/AAAA addresses for `hostname`. */
function _defaultLookup(
  hostname: string,
): Promise<Array<{ address: string; family: number }>> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

/** Validates upstream URL structure and returns normalized hostname and port. */
function _parseUpstreamOrigin(upstream: URL): {
  rawHost: string;
  port: number;
} {
  if (upstream.protocol !== "http:") {
    throw new Error("Upstream Ollama URL must use http:.");
  }
  if (upstream.username !== "" || upstream.password !== "") {
    throw new Error("Upstream Ollama URL must not contain credentials.");
  }
  if (
    upstream.search !== "" ||
    upstream.hash !== "" ||
    (upstream.pathname !== "/" && upstream.pathname !== "")
  ) {
    throw new Error(
      "Upstream Ollama URL must be an origin without path/query.",
    );
  }
  const port =
    upstream.port === "" ? DEFAULT_OLLAMA_PORT : Number(upstream.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Upstream Ollama URL port is invalid.");
  }
  const rawHost = upstream.hostname.replace(/^\[|\]$/g, "");
  if (rawHost === "") {
    throw new Error("Upstream Ollama URL must specify a hostname.");
  }
  return { rawHost, port };
}

/**
 * Validates that `upstream` uses local HTTP without credentials or query data,
 * resolves its host once at preflight, and pins a single verified local IP.
 *
 * @param upstream Configured local Ollama URL.
 * @param options Optional DNS resolver override for tests.
 * @returns Pinned local IP, address family, port, and safe Host header.
 */
export async function resolveLocalUpstream(
  upstream: URL,
  options: Readonly<ResolveLocalUpstreamOptions> = {},
): Promise<PinnedLocalUpstream> {
  const { rawHost, port } = _parseUpstreamOrigin(upstream);
  const ipVersion = isIP(rawHost);
  const resolved =
    ipVersion !== 0
      ? [{ address: rawHost, family: ipVersion }]
      : await (options.lookup ?? _defaultLookup)(rawHost);
  if (resolved.length === 0) {
    throw new Error(`Upstream Ollama host ${rawHost} did not resolve.`);
  }
  const invalid = resolved.find((entry) => {
    return !_isAllowedLocalIp(entry.address);
  });
  if (invalid !== undefined) {
    throw new Error(
      `Upstream Ollama resolved to disallowed non-local address ${invalid.address}.`,
    );
  }
  const selected = resolved[0]!;
  const family: 4 | 6 = selected.family === 6 ? 6 : 4;
  const hostLiteral = family === 6 ? `[${selected.address}]` : selected.address;
  return {
    address: selected.address,
    family,
    port,
    hostHeader: `${hostLiteral}:${port}`,
  };
}

/** Advances past JSON whitespace starting at `index`. */
function _skipWs(text: string, index: number): number {
  WS_RE.lastIndex = index;
  WS_RE.exec(text);
  return WS_RE.lastIndex;
}

/** Parses one JSON string token at `index`, validating escapes via `JSON.parse`. */
function _scanJsonString(
  text: string,
  index: number,
): { value: string; nextIndex: number } {
  JSON_STRING_RE.lastIndex = index;
  const match = JSON_STRING_RE.exec(text);
  if (match === null) {
    throw new Error("Malformed JSON string in request body.");
  }
  const parsed = JSON.parse(match[0]) as string;
  return { value: parsed, nextIndex: JSON_STRING_RE.lastIndex };
}

/** Iteratively scans a JSON array and rejects syntax errors or deep nesting. */
function _scanJsonArray(text: string, index: number, depth: number): number {
  let pos = _skipWs(text, index + 1);
  if (text[pos] === "]") {
    return pos + 1;
  }
  while (true) {
    pos = _skipWs(text, _scanJsonValue(text, pos, depth + 1));
    if (text[pos] === ",") {
      pos = _skipWs(text, pos + 1);
      continue;
    }
    if (text[pos] === "]") {
      return pos + 1;
    }
    throw new Error("Malformed JSON array in request body.");
  }
}

/** Iteratively scans a JSON object and rejects any duplicate key. */
function _scanJsonObject(text: string, index: number, depth: number): number {
  const seenKeys = new Set<string>();
  let pos = _skipWs(text, index + 1);
  if (text[pos] === "}") {
    return pos + 1;
  }
  while (true) {
    if (text[pos] !== '"') {
      throw new Error("Expected JSON object key.");
    }
    const { value: key, nextIndex } = _scanJsonString(text, pos);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate JSON key rejected: ${key}`);
    }
    seenKeys.add(key);
    const colonPos = _skipWs(text, nextIndex);
    if (text[colonPos] !== ":") {
      throw new Error("Expected ':' after JSON object key.");
    }
    pos = _skipWs(
      text,
      _scanJsonValue(text, _skipWs(text, colonPos + 1), depth + 1),
    );
    if (text[pos] === ",") {
      pos = _skipWs(text, pos + 1);
      continue;
    }
    if (text[pos] === "}") {
      return pos + 1;
    }
    throw new Error("Malformed JSON object in request body.");
  }
}

/** Dispatches a single JSON value scan with depth limit enforcement. */
function _scanJsonValue(text: string, index: number, depth: number): number {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("JSON nesting depth exceeds limit.");
  }
  const pos = _skipWs(text, index);
  const ch = text[pos];
  if (ch === "{") {
    return _scanJsonObject(text, pos, depth);
  }
  if (ch === "[") {
    return _scanJsonArray(text, pos, depth);
  }
  if (ch === '"') {
    return _scanJsonString(text, pos).nextIndex;
  }
  JSON_PRIMITIVE_RE.lastIndex = pos;
  const primitive = JSON_PRIMITIVE_RE.exec(text);
  if (primitive === null) {
    throw new Error("Malformed JSON value in request body.");
  }
  return JSON_PRIMITIVE_RE.lastIndex;
}

/**
 * Validates UTF-8 JSON bytes and rejects duplicate keys at every nesting level
 * before returning the parsed value.
 *
 * @param raw Raw UTF-8 JSON bytes.
 * @returns Parsed JSON object.
 */
export function parseStrictUniqueJson(raw: Uint8Array): unknown {
  const text = UTF8_DECODER.decode(raw);
  const end = _skipWs(text, _scanJsonValue(text, 0, 0));
  if (end !== text.length) {
    throw new Error("Unexpected trailing bytes after JSON payload.");
  }
  return JSON.parse(text);
}

/** Writes a minimal JSON error response without leaking upstream details. */
function _sendJsonError(
  res: ServerResponse,
  statusCode: number,
  code: string,
): void {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify({ error: code }), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(payload.byteLength),
    connection: "close",
  });
  res.end(payload);
}

/**
 * Rejects disallowed `Host` headers and any proxy or routing override headers
 * (`FORBIDDEN_REQUEST_HEADERS`) on incoming relay or forwarder HTTP requests.
 *
 * @param req Incoming HTTP request whose headers must be validated.
 */
export function assertSafeRequestHeaders(req: IncomingMessage): void {
  const host = req.headers.host;
  if (typeof host !== "string" || !ALLOWED_HOST_HEADER_RE.test(host)) {
    throw new Error("Disallowed Host header.");
  }
  const forbidden = Object.keys(req.headers).find((name) => {
    return FORBIDDEN_REQUEST_HEADERS.has(name.toLowerCase());
  });
  if (forbidden !== undefined) {
    throw new Error(`Disallowed request header: ${forbidden}`);
  }
}

/** Reads an incoming HTTP request body up to `maxBytes` without re-encoding. */
function _readBoundedRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (error?: Error, body?: Buffer): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (error !== undefined) {
        reject(error);
      } else {
        resolvePromise(body ?? Buffer.alloc(0));
      }
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        done(new Error("Request body exceeds maximum permitted size."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      done(undefined, Buffer.concat(chunks, total));
    });
    req.on("error", (error) => {
      done(error);
    });
  });
}

/** Filters upstream `/api/tags` payload to the single pinned local model. */
function _filterPinnedTagsPayload(raw: Buffer): Buffer {
  const parsedJson = parseStrictUniqueJson(raw);
  const parsed = UPSTREAM_TAGS_SCHEMA.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error("Upstream tags payload failed schema validation.");
  }
  const filtered = parsed.data.models.filter((entry) => {
    if (!ALLOWED_TAG_NAMES.has(entry.name)) {
      return false;
    }
    const modelField = (entry as Record<string, unknown>)["model"];
    if (typeof modelField === "string" && !ALLOWED_TAG_NAMES.has(modelField)) {
      return false;
    }
    return true;
  });
  return Buffer.from(JSON.stringify({ models: filtered }), "utf8");
}

/** Fetches `GET /api/tags` from the pinned upstream without following redirects. */
function _fetchUpstreamTags(
  pinned: Readonly<PinnedLocalUpstream>,
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const upstreamReq = httpRequest(
      {
        host: pinned.address,
        port: pinned.port,
        family: pinned.family,
        method: "GET",
        path: "/api/tags",
        agent: false,
        headers: {
          host: pinned.hostHeader,
          accept: "application/json",
          connection: "close",
        },
        timeout: TAGS_TIMEOUT_MS,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          upstreamRes.destroy();
          reject(new Error("Upstream tags returned a disallowed redirect."));
          return;
        }
        if (status !== 200) {
          upstreamRes.destroy();
          reject(new Error(`Upstream tags returned status ${status}.`));
          return;
        }
        void _readBoundedRequestBody(upstreamRes, MAX_TAGS_BODY_BYTES).then(
          resolvePromise,
          reject,
        );
      },
    );
    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream tags request timed out."));
    });
    upstreamReq.on("error", reject);
    upstreamReq.end();
  });
}

/** Handles `GET /api/tags` with empty-body check and single-model filtering. */
async function _handleTagsRequest(
  state: RelayState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const body = await _readBoundedRequestBody(req, 1024);
    if (body.byteLength > 0) {
      _sendJsonError(res, 400, "unexpected_body");
      return;
    }
  } catch {
    _sendJsonError(res, 400, "unexpected_body");
    return;
  }
  try {
    const raw = await _fetchUpstreamTags(state.pinned);
    if (state.deliveryCut) {
      return;
    }
    const filtered = _filterPinnedTagsPayload(raw);
    if (state.deliveryCut || res.destroyed || res.writableEnded) {
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(filtered.byteLength),
    });
    res.end(filtered);
  } catch {
    _sendJsonError(res, 502, "upstream_tags_rejected");
  }
}

/** Validates initial or subsequent chat request payload strictly before forwarding. */
function _validateChatPayload(
  state: RelayState,
  parsed: unknown,
  isInitialRequest: boolean,
): void {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Chat request body must be a JSON object.");
  }
  const record = parsed as Record<string, unknown>;
  const forbidden = OMITTED_REQUEST_FIELDS.find((field) => {
    return Object.prototype.hasOwnProperty.call(record, field);
  });
  if (forbidden !== undefined) {
    throw new Error(`Chat request included forbidden field ${forbidden}.`);
  }
  if (isInitialRequest) {
    const validate = state.options.validateInitialRequest;
    if (validate !== undefined) {
      validate(parsed);
      return;
    }
    assertWire({
      arm: state.options.arm,
      request: parsed,
      packageDir: state.options.packageDir,
      cwd: state.options.cwd,
      root: state.options.root,
    });
    return;
  }
  const later = LATER_TURN_REQUEST_SCHEMA.safeParse(parsed);
  if (!later.success) {
    throw new Error("Follow-up chat request failed strict schema validation.");
  }
}

/** Writes response status and safe content-type header when downstream is open. */
function _writeDownstreamHead(
  upstreamRes: IncomingMessage,
  res: ServerResponse,
  status: number,
): void {
  const contentType = upstreamRes.headers["content-type"];
  const headers: Record<string, string> = {};
  if (typeof contentType === "string") {
    headers["content-type"] = contentType;
  }
  res.writeHead(status, headers);
}

type FinishChatSummary = {
  statusCode: number;
  interrupted: boolean;
  endedCleanly: boolean;
  drainTimedOut: boolean;
  error: boolean;
};

type AttachUpstreamHandlersOptions = {
  state: RelayState;
  statusCode: number;
  upstreamRes: IncomingMessage;
  res: ServerResponse;
  isDownstreamOpen: () => boolean;
  wasInterrupted: () => boolean;
  onDrain: () => void;
  onFinished: (summary: Readonly<FinishChatSummary>) => void;
};

type AttachUpstreamStreamOptions = AttachUpstreamHandlersOptions & {
  requestOrdinal: number;
};

/** Attaches upstream `end`, `error`, and `close` handlers for one chat stream. */
function _attachUpstreamEndHandlers(
  options: Readonly<AttachUpstreamHandlersOptions>,
): void {
  let ended = false;
  const onFailure = (): void => {
    if (ended) {
      return;
    }
    options.res.off("drain", options.onDrain);
    if (options.isDownstreamOpen() && !options.res.destroyed) {
      options.res.destroy();
    }
    options.onFinished({
      statusCode: options.statusCode,
      interrupted: options.wasInterrupted(),
      endedCleanly: false,
      drainTimedOut: false,
      error: true,
    });
  };
  options.upstreamRes.on("end", () => {
    ended = true;
    options.upstreamRes.off("close", onFailure);
    options.upstreamRes.off("error", onFailure);
    options.res.off("drain", options.onDrain);
    if (
      options.isDownstreamOpen() &&
      !options.state.deliveryCut &&
      !options.res.destroyed
    ) {
      options.res.end();
    }
    options.onFinished({
      statusCode: options.statusCode,
      interrupted: options.wasInterrupted(),
      endedCleanly: true,
      drainTimedOut: false,
      error: false,
    });
  });
  options.upstreamRes.on("error", onFailure);
  options.upstreamRes.on("close", onFailure);
}

/** Attaches upstream chunk and completion handlers with backpressure and cutoff. */
function _attachUpstreamStream(
  options: Readonly<AttachUpstreamStreamOptions>,
): void {
  const { state, requestOrdinal, upstreamRes, res, isDownstreamOpen, onDrain } =
    options;
  upstreamRes.on("data", (chunk: Buffer) => {
    const delivered =
      isDownstreamOpen() && !state.deliveryCut && !res.destroyed;
    state.options.observe(chunk);
    state.options.onRequestBytes?.({ requestOrdinal, chunk, delivered });
    if (delivered && !res.write(chunk)) {
      upstreamRes.pause();
      res.once("drain", onDrain);
    }
  });
  _attachUpstreamEndHandlers(options);
}

/** Rejects a 3xx upstream redirect response without following it. */
function _rejectUpstreamRedirect(
  upstreamRes: IncomingMessage,
  res: ServerResponse,
  onFinished: (summary: Readonly<FinishChatSummary>) => void,
): void {
  upstreamRes.destroy();
  _sendJsonError(res, 502, "upstream_redirect_denied");
  onFinished({
    statusCode: 502,
    interrupted: false,
    endedCleanly: false,
    drainTimedOut: false,
    error: true,
  });
}

/** Binds downstream close/error/cut listeners and returns backpressure helpers. */
function _bindDownstreamLifecycle(
  state: RelayState,
  upstreamRes: IncomingMessage,
  res: ServerResponse,
  chat: ActiveChatState,
): {
  onDrain: () => void;
  isDownstreamOpen: () => boolean;
  wasInterrupted: () => boolean;
} {
  let downstreamOpen = !state.deliveryCut && !res.destroyed;
  let interrupted = state.deliveryCut || res.destroyed;
  const onDrain = (): void => {
    if (!upstreamRes.destroyed) {
      upstreamRes.resume();
    }
  };
  const detachDownstream = (): void => {
    if (!res.writableEnded) {
      interrupted = true;
    }
    downstreamOpen = false;
    res.off("drain", onDrain);
    if (!upstreamRes.destroyed) {
      upstreamRes.resume();
    }
  };
  chat.onCut = detachDownstream;
  res.once("close", detachDownstream);
  res.once("error", detachDownstream);
  return {
    onDrain,
    isDownstreamOpen: () => {
      return downstreamOpen;
    },
    wasInterrupted: () => {
      return interrupted || state.deliveryCut;
    },
  };
}

/** Pipes one upstream chat response to `observe` and (until cut) to `res`. */
function _pipeChatResponse(
  state: RelayState,
  upstreamRes: IncomingMessage,
  res: ServerResponse,
  chat: ActiveChatState,
  onFinished: (summary: Readonly<FinishChatSummary>) => void,
): void {
  const status = upstreamRes.statusCode ?? 502;
  if (status >= 300 && status < 400) {
    _rejectUpstreamRedirect(upstreamRes, res, onFinished);
    return;
  }
  const lifecycle = _bindDownstreamLifecycle(state, upstreamRes, res, chat);
  if (lifecycle.isDownstreamOpen()) {
    _writeDownstreamHead(upstreamRes, res, status);
  }
  _attachUpstreamStream({
    state,
    requestOrdinal: chat.requestOrdinal,
    statusCode: status,
    upstreamRes,
    res,
    isDownstreamOpen: lifecycle.isDownstreamOpen,
    wasInterrupted: lifecycle.wasInterrupted,
    onDrain: lifecycle.onDrain,
    onFinished,
  });
}

/** Opens the pinned upstream HTTP POST for one validated chat request. */
function _openUpstreamChatRequest(
  pinned: Readonly<PinnedLocalUpstream>,
  bodyByteLength: number,
): ClientRequest {
  return httpRequest({
    host: pinned.address,
    port: pinned.port,
    family: pinned.family,
    method: "POST",
    path: "/v1/chat/completions",
    agent: false,
    headers: {
      host: pinned.hostHeader,
      "content-type": "application/json",
      "content-length": String(bodyByteLength),
      accept: "text/event-stream, application/json",
      connection: "close",
    },
  });
}

/** Emits `onRequestEnd` once and releases the active serial chat slot. */
function _completeChatSlot(
  state: RelayState,
  requestOrdinal: number,
  summary: Readonly<FinishChatSummary>,
): void {
  state.completedChatCount += 1;
  state.activeChat = undefined;
  state.chatClaimed = false;
  const drainFailed =
    summary.drainTimedOut || (summary.interrupted && !summary.endedCleanly);
  const drained =
    summary.interrupted && summary.endedCleanly && !summary.drainTimedOut;
  state.options.onRequestEnd?.({
    requestOrdinal,
    statusCode: summary.statusCode,
    interrupted: summary.interrupted,
    drained,
    drainFailed,
    error: summary.error,
  });
}

type CreateActiveChatOptions = {
  requestOrdinal: number;
  upstreamReq: ClientRequest;
  donePromise: Promise<void>;
  finish: (summary: Readonly<FinishChatSummary>) => void;
};

/** Constructs the mutable active-chat tracking record for one in-flight call. */
function _createActiveChatState(
  options: Readonly<CreateActiveChatOptions>,
): ActiveChatState {
  const chat: ActiveChatState = {
    requestOrdinal: options.requestOrdinal,
    upstreamReq: options.upstreamReq,
    upstreamRes: undefined,
    donePromise: options.donePromise,
    onCut: () => {},
    onDrainTimeout: () => {
      options.finish({
        statusCode: chat.upstreamRes?.statusCode ?? 0,
        interrupted: true,
        endedCleanly: false,
        drainTimedOut: true,
        error: true,
      });
    },
  };
  return chat;
}

/** Creates a single-fire chat completion callback paired with its drain promise. */
function _createChatSettlement(
  state: RelayState,
  requestOrdinal: number,
): {
  donePromise: Promise<void>;
  finish: (summary: Readonly<FinishChatSummary>) => void;
} {
  let resolveDone: (() => void) | undefined;
  let settled = false;
  const donePromise = new Promise<void>((resolvePromise) => {
    resolveDone = resolvePromise;
  });
  const finish = (summary: Readonly<FinishChatSummary>): void => {
    if (settled) {
      return;
    }
    settled = true;
    _completeChatSlot(state, requestOrdinal, summary);
    resolveDone?.();
  };
  return { donePromise, finish };
}

/** Forwards verified original chat bytes to the pinned upstream and tracks drain. */
function _forwardChatRequest(
  state: RelayState,
  requestOrdinal: number,
  rawBody: Buffer,
  res: ServerResponse,
): void {
  const { donePromise, finish } = _createChatSettlement(state, requestOrdinal);
  const upstreamReq = _openUpstreamChatRequest(
    state.pinned,
    rawBody.byteLength,
  );
  const chat = _createActiveChatState({
    requestOrdinal,
    upstreamReq,
    donePromise,
    finish,
  });
  state.activeChat = chat;
  upstreamReq.on("response", (upstreamRes) => {
    chat.upstreamRes = upstreamRes;
    _pipeChatResponse(state, upstreamRes, res, chat, finish);
  });
  upstreamReq.on("error", () => {
    _sendJsonError(res, 502, "upstream_chat_error");
    finish({
      statusCode: 502,
      interrupted: state.deliveryCut,
      endedCleanly: false,
      drainTimedOut: false,
      error: true,
    });
  });
  upstreamReq.end(rawBody);
}

/** Validates raw chat bytes and notifies `begin`/`onRequestStart`, returning ordinal. */
function _acceptChatRequest(state: RelayState, rawBody: Buffer): number {
  const parsed = parseStrictUniqueJson(rawBody);
  const isInitial = state.completedChatCount === 0;
  _validateChatPayload(state, parsed, isInitial);
  const requestOrdinal = state.nextRequestOrdinal + 1;
  state.nextRequestOrdinal = requestOrdinal;
  state.options.begin(rawBody);
  state.options.onRequestStart?.({
    requestOrdinal,
    body: rawBody,
    isInitial,
  });
  return requestOrdinal;
}

/** Validates and dispatches `POST /v1/chat/completions` with serial locking. */
async function _handleChatRequest(
  state: RelayState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (state.chatClaimed || state.activeChat !== undefined) {
    _sendJsonError(res, 409, "parallel_generation_denied");
    return;
  }
  state.chatClaimed = true;
  let forwarded = false;
  try {
    let rawBody: Buffer;
    try {
      rawBody = await _readBoundedRequestBody(req, MAX_CHAT_BODY_BYTES);
    } catch {
      _sendJsonError(res, 413, "body_too_large");
      return;
    }
    if (state.deliveryCut || state.closed) {
      _sendJsonError(res, 503, "relay_cut");
      return;
    }
    let requestOrdinal = 0;
    try {
      requestOrdinal = _acceptChatRequest(state, rawBody);
    } catch {
      _sendJsonError(res, 400, "invalid_chat_request");
      return;
    }
    forwarded = true;
    _forwardChatRequest(state, requestOrdinal, rawBody, res);
  } finally {
    if (!forwarded) {
      state.chatClaimed = false;
    }
  }
}

/** Checks per-slot `X-Magpie-Relay-Token` header in constant time when enabled. */
function _hasValidRelayToken(state: RelayState, req: IncomingMessage): boolean {
  if (state.authToken === undefined) {
    return true;
  }
  const rawHeader = req.headers[RELAY_AUTH_TOKEN_HEADER];
  if (typeof rawHeader !== "string" || rawHeader === "") {
    return false;
  }
  const actual = Buffer.from(rawHeader, "utf8");
  const expected = Buffer.from(state.authToken, "utf8");
  if (actual.byteLength !== expected.byteLength) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

/** Routes incoming relay HTTP requests, rejecting every unapproved target. */
async function _handleIncomingRequest(
  state: RelayState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (state.deliveryCut || state.closed) {
    _sendJsonError(res, 503, "relay_closed");
    return;
  }
  if (!_hasValidRelayToken(state, req)) {
    _sendJsonError(res, 403, "invalid_relay_token");
    return;
  }
  try {
    assertSafeRequestHeaders(req);
  } catch {
    _sendJsonError(res, 400, "disallowed_headers");
    return;
  }
  if (req.method === "GET" && req.url === "/api/tags") {
    await _handleTagsRequest(state, req, res);
    return;
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    await _handleChatRequest(state, req, res);
    return;
  }
  _sendJsonError(res, 403, "route_or_method_denied");
}

/** Ensures a per-slot Unix socket path is clean and unoccupied before binding. */
async function _assertFreshSocketPath(socketPath: string): Promise<void> {
  if (
    socketPath === "" ||
    socketPath.includes("\0") ||
    !isAbsolute(socketPath)
  ) {
    throw new Error("Relay socketPath must be a non-empty absolute path.");
  }
  if (socketPath.split(/[/\\]/).includes("..")) {
    throw new Error("Relay socketPath must not contain '..' segments.");
  }
  try {
    await lstat(socketPath);
    throw new Error(
      `Refusing to reuse existing relay socket path: ${socketPath}`,
    );
  } catch (error: unknown) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return;
    }
    throw error;
  }
}

/** Closes the listening endpoint and unlinks the Unix socket if present. */
function _revokeListeningEndpoint(state: RelayState): Promise<void> {
  if (state.revokePromise !== undefined) {
    return state.revokePromise;
  }
  state.revokePromise = new Promise<void>((resolvePromise) => {
    state.server.close(() => {
      resolvePromise();
    });
  }).then(async () => {
    if (state.socketPath !== undefined) {
      await unlink(state.socketPath).catch(() => {});
    }
  });
  return state.revokePromise;
}

/** Validates that `socketMode` is strictly `0o600` or `0o660` (never world-accessible). */
function _assertSafeSocketMode(socketMode: number | undefined): number {
  const mode = socketMode ?? 0o600;
  if (!ALLOWED_SOCKET_MODES.has(mode)) {
    throw new Error(
      `Disallowed relay socketMode ${mode.toString(8)}; only 0600 or 0660 permissions are permitted.`,
    );
  }
  return mode;
}

/** Validates TCP host/port/authToken options, failing closed on unauth 0.0.0.0. */
function _resolveTcpListenOptions(options: Readonly<StartRelayOptions>): {
  host: "127.0.0.1" | "0.0.0.0";
  port: number;
  authToken: string | undefined;
} {
  const host = options.listenHost ?? "127.0.0.1";
  if (!ALLOWED_LISTEN_HOSTS.has(host)) {
    throw new Error(`Disallowed relay listenHost: ${host}`);
  }
  const port = options.listenPort ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid relay listenPort: ${port}`);
  }
  const authToken = options.authToken;
  if (authToken !== undefined && authToken.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `Relay authToken must be at least ${MIN_AUTH_TOKEN_LENGTH} characters.`,
    );
  }
  if (host === "0.0.0.0" && authToken === undefined) {
    throw new Error("Binding relay to 0.0.0.0 requires authToken.");
  }
  return { host, port, authToken };
}

/** Binds the relay HTTP server to a per-slot Unix socket or TCP endpoint. */
async function _listenRelayServer(
  server: Server,
  options: Readonly<StartRelayOptions>,
): Promise<URL | undefined> {
  if (options.socketPath !== undefined) {
    const mode = _assertSafeSocketMode(options.socketMode);
    await _assertFreshSocketPath(options.socketPath);
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(options.socketPath, () => {
        server.off("error", reject);
        resolvePromise();
      });
    });
    await chmod(options.socketPath, mode);
    return undefined;
  }
  const tcp = _resolveTcpListenOptions(options);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(tcp.port, tcp.host, () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address for host relay.");
  }
  return new URL(`http://127.0.0.1:${addr.port}`);
}

/** Cuts downstream delivery immediately and revokes the task endpoint. */
function _cutRelayDelivery(state: RelayState): void {
  if (state.deliveryCut) {
    return;
  }
  state.deliveryCut = true;
  state.activeChat?.onCut();
  state.clientSockets.forEach((socket) => {
    if (!socket.destroyed) {
      socket.destroy();
    }
  });
  state.clientSockets.clear();
  void _revokeListeningEndpoint(state);
}

/** Waits for any in-flight upstream stream to drain within the configured cap. */
async function _drainActiveChat(state: RelayState): Promise<void> {
  const active = state.activeChat;
  if (active === undefined) {
    return;
  }
  const timeoutMs = state.options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      active.donePromise,
      new Promise<never>((_resolvePromise, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Upstream drain timed out after ${timeoutMs} ms.`));
          active.onDrainTimeout();
          active.upstreamReq.destroy();
          active.upstreamRes?.destroy();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Creates the initial mutable `RelayState` for a bound relay server. */
function _createInitialRelayState(
  pinned: Readonly<PinnedLocalUpstream>,
  options: Readonly<StartRelayOptions>,
  server: Server,
): RelayState {
  return {
    pinned,
    options,
    server,
    socketPath: options.socketPath,
    authToken: options.authToken,
    clientSockets: new Set<Socket>(),
    activeChat: undefined,
    chatClaimed: false,
    completedChatCount: 0,
    nextRequestOrdinal: 0,
    deliveryCut: false,
    closed: false,
    revokePromise: undefined,
  };
}

/** Builds the public `Relay` control handle backed by `state`. */
function _createRelayHandle(state: RelayState, url: URL | undefined): Relay {
  return {
    url,
    socketPath: state.options.socketPath,
    authToken: state.authToken,
    upstreamHost: state.pinned.address,
    upstreamPort: state.pinned.port,
    cutDelivery: () => {
      _cutRelayDelivery(state);
    },
    drain: () => {
      return _drainActiveChat(state);
    },
    close: async () => {
      state.closed = true;
      _cutRelayDelivery(state);
      state.activeChat?.upstreamReq.destroy();
      state.activeChat?.upstreamRes?.destroy();
      await _revokeListeningEndpoint(state);
    },
    isDeliveryCut: () => {
      return state.deliveryCut;
    },
  };
}

/**
 * Starts the supervised Ollama relay pinned to a verified local upstream.
 * Exposes only filtered `GET /api/tags` and strictly validated serial
 * `POST /v1/chat/completions`, preserving exact forwarded bytes and supporting
 * independent delivery cutoff (`cutDelivery`) and upstream measurement drain.
 *
 * @param options Upstream URL, arm identity, request/chunk callbacks, and socket options.
 * @returns Running `Relay` control handle.
 */
export async function startRelay(
  options: Readonly<StartRelayOptions>,
): Promise<Relay> {
  const pinned = await resolveLocalUpstream(options.upstream, {
    lookup: options.lookup,
  });
  const server = createServer();
  const state = _createInitialRelayState(pinned, options, server);
  server.on("connection", (socket) => {
    state.clientSockets.add(socket);
    socket.once("close", () => {
      state.clientSockets.delete(socket);
    });
  });
  server.on("request", (req, res) => {
    void _handleIncomingRequest(state, req, res).catch(() => {
      _sendJsonError(res, 500, "relay_internal_error");
    });
  });
  const url = await _listenRelayServer(server, options);
  return _createRelayHandle(state, url);
}
