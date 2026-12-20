import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import { assertWire, OMITTED_REQUEST_FIELDS } from "../baseline/baseline.ts";
import { isRecord } from "../shared/fsNoFollow.ts";
import type { RelayState } from "./relayTypes.ts";

const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;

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

/** Validates initial or subsequent chat request payload before forwarding. */
export function validateChatPayload(
  state: RelayState,
  parsed: unknown,
  isInitialRequest: boolean,
): void {
  if (!isRecord(parsed)) {
    throw new Error("Chat request body must be a JSON object.");
  }
  const forbidden = OMITTED_REQUEST_FIELDS.find((field) => {
    return Object.prototype.hasOwnProperty.call(parsed, field);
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
