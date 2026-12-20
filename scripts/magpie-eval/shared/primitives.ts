import { timingSafeEqual } from "node:crypto";

/** Supported POSIX termination signals recorded on worker exits. */
export const WORKER_EXIT_SIGNALS = [
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
  "SIGHUP",
  "SIGABRT",
] as const;

/** Normalized worker termination signal union from `WORKER_EXIT_SIGNALS`. */
export type WorkerExitSignal = (typeof WORKER_EXIT_SIGNALS)[number];

/** Returns true when `value` is a recognized `WorkerExitSignal`. */
export function isWorkerExitSignal(value: unknown): value is WorkerExitSignal {
  return (
    typeof value === "string" &&
    (WORKER_EXIT_SIGNALS as readonly string[]).includes(value)
  );
}

/** Compares two strings by UTF-16 code units for deterministic sorting. */
export function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/** Constant-time UTF-8 string comparison for control/relay tokens. */
export function tokensEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  return (
    actualBuf.length === expectedBuf.length &&
    timingSafeEqual(actualBuf, expectedBuf)
  );
}

/** Normalizes `-0` to `0` for deterministic JSON and statistical output. */
export function cleanZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}
