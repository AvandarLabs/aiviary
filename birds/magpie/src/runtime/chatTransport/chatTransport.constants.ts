import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";

/** Exact prescribed local chat completions endpoint for Magpie. */
export const CHAT_COMPLETIONS_URL =
  `${MAGPIE_MODEL.baseUrl}/chat/completions` as const;

/** Internal request header correlating a normal turn with its physical send. */
export const MAGPIE_TURN_CORRELATION_HEADER =
  "x-magpie-turn-correlation" as const;

/** Global symbol tagging installed Magpie `fetch` wrappers without stacking. */
export const TRANSPORT_RECORD_SYMBOL = Symbol.for(
  "avandar.magpie.chatTransport.record.v1",
);

/** Loopback hostnames checked when classifying local Ollama provider calls. */
export const LOOPBACK_OLLAMA_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "0.0.0.0",
]);

/** HTTP status codes guaranteed by Fetch to carry no response body. */
export const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** Non-retryable HTTP status used for terminal Magpie transport blocks. */
export const TERMINAL_BLOCK_STATUS = 403 as const;

/** JSON error type for terminal Magpie transport block responses. */
export const TERMINAL_BLOCK_TYPE = "magpie_runtime_blocked" as const;

/** Response header naming the terminal Magpie block reason code. */
export const TERMINAL_BLOCK_HEADER = "x-magpie-runtime-blocked" as const;

/** Non-retryable HTTP status used when a prepared run aborts cleanly. */
export const RUN_ABORTED_STATUS = 499 as const;

/** JSON error type for canceled prepared-run responses. */
export const RUN_ABORTED_TYPE = "magpie_run_aborted" as const;

/** Response header marking a synthetic canceled-run response. */
export const RUN_ABORTED_HEADER = "x-magpie-run-aborted" as const;

/** Bounded per-line buffer cap for detecting `data: [DONE]` SSE frames. */
export const MAX_SSE_DONE_LINE_LENGTH = 16 as const;

/** Bounded FIFO capacity for pending and auxiliary correlation nonces. */
export const MAX_TRACKED_AUXILIARY_TOKENS = 128 as const;

/** Diagnostic for ambiguous preparation with multiple pending headers. */
export const MULTIPLE_PENDING_HEADERS_MESSAGE =
  "Magpie blocked an ambiguous provider request because multiple pending turn headers preceded preparation." as const;

/** Diagnostic for ambiguous preparation after pending-header overflow. */
export const PENDING_HEADER_OVERFLOW_MESSAGE =
  "Magpie blocked an ambiguous provider request because pending turn header tracking overflowed before preparation." as const;

/** Line-ending pattern splitting SSE frames across LF, CRLF, and CR. */
export const SSE_LINE_SPLIT_PATTERN = /\r\n|\n|\r/;
