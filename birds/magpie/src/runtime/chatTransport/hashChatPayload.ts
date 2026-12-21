import { createHash } from "node:crypto";

/**
 * Computes a SHA-256 digest of compact `{ messages, tools }` JSON without
 * retaining prompt text, used to correlate prepared turns and retries.
 */
export function hashChatPayload(
  payload: Readonly<{
    messages: readonly unknown[];
    tools?: readonly unknown[];
  }>,
): string {
  const compactJson = JSON.stringify({
    messages: payload.messages,
    tools: payload.tools,
  });
  return createHash("sha256").update(compactJson).digest("hex");
}
