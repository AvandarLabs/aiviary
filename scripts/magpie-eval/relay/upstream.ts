import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import { isRecord } from "../shared/fsNoFollow.ts";
import type {
  LocalLookupFn,
  PinnedLocalUpstream,
  RelayState,
  RelayWritableResponse,
} from "./relayTypes.ts";
import { parseStrictUniqueJson } from "./strictJson.ts";

const DEFAULT_OLLAMA_PORT = 11434 as const;
const TAGS_TIMEOUT_MS = 5_000 as const;
const MAX_TAGS_BODY_BYTES = 1024 * 1024;

const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;
const ALLOWED_TAG_NAMES = new Set([
  PINNED_MODEL_ID,
  `${PINNED_MODEL_ID}:latest`,
]);

const IPV6_ULA_RE = /^f[cd][0-9a-f]{2}:/i;

const UPSTREAM_TAGS_SCHEMA = z.looseObject({
  models: z.array(z.looseObject({ name: z.string().min(1) })),
});

/** Returns true iff an IPv4 address belongs to loopback or RFC1918 space. */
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

/** Returns true iff an IPv4 or IPv6 address is strictly local. */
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

/** Validates upstream URL structure and returns normalized hostname/port. */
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
export async function getLocalUpstreamFromUrl(
  upstream: URL,
  options: Readonly<{ lookup?: LocalLookupFn }> = {},
): Promise<PinnedLocalUpstream> {
  const { rawHost, port } = _parseUpstreamOrigin(upstream);
  const ipVersion = isIP(rawHost);
  const resolved =
    ipVersion !== 0
      ? [{ address: rawHost, family: ipVersion }]
      : await (
          options.lookup ??
          ((hostname: string) => {
            return dnsLookup(hostname, { all: true, verbatim: true });
          })
        )(rawHost);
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

/** Writes a minimal JSON error response without leaking upstream details. */
export function sendJsonError(
  response: RelayWritableResponse,
  statusCode: number,
  code: string,
): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify({ error: code }), "utf8");
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(payload.byteLength),
    connection: "close",
  });
  response.end(payload);
}

/** Reads an incoming HTTP request body up to `maxBytes` without re-encoding. */
export function readBoundedRequestBody(
  request: Readable,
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
    request.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        request.destroy();
        done(new Error("Request body exceeds maximum permitted size."));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      done(undefined, Buffer.concat(chunks, total));
    });
    request.on("error", (error) => {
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
    const modelField = isRecord(entry) ? entry["model"] : undefined;
    if (typeof modelField === "string" && !ALLOWED_TAG_NAMES.has(modelField)) {
      return false;
    }
    return true;
  });
  return Buffer.from(JSON.stringify({ models: filtered }), "utf8");
}

/** Fetches `GET /api/tags` from the pinned upstream without redirects. */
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
        void readBoundedRequestBody(upstreamRes, MAX_TAGS_BODY_BYTES).then(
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

/** Handles `GET /api/tags` with empty-body check and single-model filter. */
export async function handleTagsRequest(
  state: RelayState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const body = await readBoundedRequestBody(request, 1024);
    if (body.byteLength > 0) {
      sendJsonError(response, 400, "unexpected_body");
      return;
    }
  } catch {
    sendJsonError(response, 400, "unexpected_body");
    return;
  }
  try {
    const raw = await _fetchUpstreamTags(state.pinned);
    if (state.deliveryCut) {
      return;
    }
    const filtered = _filterPinnedTagsPayload(raw);
    if (state.deliveryCut || response.destroyed || response.writableEnded) {
      return;
    }
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(filtered.byteLength),
    });
    response.end(filtered);
  } catch {
    sendJsonError(response, 502, "upstream_tags_rejected");
  }
}
