import { z } from "zod";

/** Role tag emitted by `observe.mjs` for wrapper vs child processes. */
export const TELEMETRY_ROLE_SCHEMA = z.enum(["wrapper", "child"]);

/** Schema for observer startup ready lines. */
export const READY_EVENT_SCHEMA = z.looseObject({
  kind: z.literal("ready"),
  role: TELEMETRY_ROLE_SCHEMA.optional(),
  argv: z.array(z.string()).optional(),
});

/** Schema for observed filesystem read/write events. */
export const FS_EVENT_SCHEMA = z.looseObject({
  kind: z.enum(["read", "write"]),
  role: TELEMETRY_ROLE_SCHEMA,
  op: z.string(),
  path: z.string(),
  isLock: z.boolean(),
  pid: z.number(),
});

/** Schema for observed child-process spawn events. */
export const SPAWN_EVENT_SCHEMA = z.looseObject({
  kind: z.literal("spawn"),
  role: TELEMETRY_ROLE_SCHEMA,
  op: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  env: z.record(z.string(), z.string()),
  pid: z.number(),
});

/** Schema for observed network connection events. */
export const CONNECTION_EVENT_SCHEMA = z.looseObject({
  kind: z.literal("connection"),
  role: TELEMETRY_ROLE_SCHEMA,
  op: z.string(),
  url: z.string(),
  target: z.string(),
  blocked: z.boolean(),
  redirectedToFake: z.boolean(),
  pid: z.number(),
});

/** Discriminated union of all telemetry JSONL lines from `observe.mjs`. */
export const TELEMETRY_LINE_SCHEMA = z.discriminatedUnion("kind", [
  READY_EVENT_SCHEMA,
  FS_EVENT_SCHEMA,
  SPAWN_EVENT_SCHEMA,
  CONNECTION_EVENT_SCHEMA,
]);

/** Schema for captured OpenAI-compatible chat request bodies. */
export const CAPTURED_CHAT_BODY_SCHEMA = z.looseObject({
  tools: z
    .array(
      z.looseObject({
        function: z.looseObject({ name: z.string().optional() }).optional(),
      }),
    )
    .optional(),
  messages: z
    .array(
      z.looseObject({
        role: z.string().optional(),
        content: z.unknown().optional(),
      }),
    )
    .optional(),
});

/** Schema for JSON-RPC response lines returned by pi RPC mode. */
export const RPC_RESPONSE_SCHEMA = z.looseObject({
  type: z.literal("response"),
  success: z.boolean().optional(),
  data: z.looseObject({ cancelled: z.boolean().optional() }).optional(),
});
