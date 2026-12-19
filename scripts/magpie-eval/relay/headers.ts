import type { IncomingMessage } from "node:http";

/** Request header name carrying the per-slot secret token for TCP relay auth. */
export const RELAY_AUTH_TOKEN_HEADER = "x-magpie-relay-token" as const;

const ALLOWED_HOST_HEADER_RE =
  /^(?:localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)(?::[0-9]{1,5})?$/i;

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
