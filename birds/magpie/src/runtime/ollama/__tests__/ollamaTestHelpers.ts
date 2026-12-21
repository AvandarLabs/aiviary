import type { OllamaFetcher, OllamaRequestInit } from "../ollama.ts";

/** Captured HTTP request recorded by `createScriptedFetch`. */
export type RecordedRequest = {
  method: string;
  url: string;
  path: string;
  body: unknown;
  dispatcher: unknown;
  redirect: RequestInit["redirect"];
  signal: AbortSignal | undefined;
};

/** Scripted responder invoked for one captured Ollama request. */
export type ScriptedResponseHandler = (
  request: RecordedRequest,
) => Promise<Response> | Response;

/** Scripted fetch implementation and its ordered captured requests. */
export type ScriptedFetch = {
  fetcher: OllamaFetcher;
  requests: RecordedRequest[];
};

function _parseRequestBody(rawBody: OllamaRequestInit["body"]): unknown {
  if (typeof rawBody !== "string") {
    return rawBody;
  }
  const parsed: unknown = JSON.parse(rawBody);
  return parsed;
}

/** Creates an ordered scripted OllamaFetcher rejecting extra calls. */
export function createScriptedFetch(
  handlers: readonly ScriptedResponseHandler[],
): ScriptedFetch {
  const requests: RecordedRequest[] = [];
  let callIndex = 0;

  const fetcher: OllamaFetcher = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsedUrl = new URL(url);
    const recorded: RecordedRequest = {
      method: init?.method ?? "GET",
      url,
      path: parsedUrl.pathname,
      body: _parseRequestBody(init?.body),
      dispatcher: init?.dispatcher,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
    };
    requests.push(recorded);
    const handler = handlers[callIndex];
    callIndex += 1;
    if (handler === undefined) {
      throw new Error(
        `Unexpected Ollama fetch call #${callIndex}: ${recorded.method} ${recorded.path}`,
      );
    }
    return await handler(recorded);
  };

  return { fetcher, requests };
}

/** Creates an HTTP 200 JSON `Response` for Ollama metadata tests. */
export function createJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Creates an HTTP 200 `Response` whose stream hangs until cancelled. */
export function createHangingBodyResponse(
  onCancel: () => Promise<void> | void,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start() {
      // Never enqueues or closes until cancelled or aborted.
    },
    cancel() {
      return onCancel();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
