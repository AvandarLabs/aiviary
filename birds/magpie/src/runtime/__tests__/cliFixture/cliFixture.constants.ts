import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Absolute path to Magpie's real CLI entry point. */
export const MAGPIE_MAIN_PATH = fileURLToPath(
  new URL("../../../main.ts", import.meta.url),
);

/** Default synthetic available memory reported by the wrapper preload. */
export const DEFAULT_AVAILABLE_MEMORY_BYTES = 48 * 2 ** 30;

/** Default bounded execution timeout for controlled CLI runs. */
export const DEFAULT_TIMEOUT_MS = 20_000;

/** Default lease horizon for initially warm fixture residents. */
export const DEFAULT_WARM_LEASE_MS = 20 * 60_000;

/** Lease horizon granted when the fixture serves `/api/generate`. */
export const RENEWED_LEASE_MS = 10 * 60_000;

/** Zod validator for generic JSON object payloads in fixture helpers. */
export const RECORD_SCHEMA = z.record(z.string(), z.unknown());

/** Zod validator for spawn records emitted by the preload script. */
export const SPAWN_RECORD_SCHEMA = z.object({
  kind: z.literal("spawn"),
  role: z.enum(["wrapper", "child"]),
  op: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
});
