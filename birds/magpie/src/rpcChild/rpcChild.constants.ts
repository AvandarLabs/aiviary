import { WALL_BUDGET_MS } from "../guards/bindGuards/bindGuards.types.ts";
import type { RpcChildHooks, RpcChildWording } from "./rpcChild.types.ts";

/** Max UTF-8 bytes allowed for one incoming RPC JSONL frame (4 MiB). */
export const MAX_RPC_FRAME_BYTES = 4 * 1024 * 1024;

/** Max child stderr bytes retained strictly before readiness (4 KiB). */
export const MAX_STARTUP_STDERR_BYTES = 4_096;

/** Max milliseconds allowed for a guarded child to emit readiness (5m). */
export const RPC_STARTUP_TIMEOUT_MS = 5 * 60_000;

/** Max milliseconds allowed for one prompt to settle (1h budget). */
export const RPC_PROMPT_TIMEOUT_MS = WALL_BUDGET_MS;

/** Grace window before escalating child shutdown to `SIGTERM` (5 seconds). */
export const RPC_SHUTDOWN_GRACE_MS = 5_000;

/** Grace window after `SIGTERM` before escalating to `SIGKILL` (5 seconds). */
export const RPC_KILL_GRACE_MS = 5_000;

/** Words each workflow uses in child errors and RPC command IDs. */
export const RPC_CHILD_WORDING: Readonly<
  Record<RpcChildHooks["label"], RpcChildWording>
> = {
  planning: { title: "Planning", commandIdPrefix: "plan" },
  build: { title: "Build", commandIdPrefix: "build" },
};
