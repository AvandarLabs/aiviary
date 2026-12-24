import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";

/** Planning CLI fixtures tracked for cleanup after safety tests. */
export const safetyFixtures: CliFixture[] = [];
/** Synthetic secret marker used to detect data exposure in tests. */
export const SECRET_VALUE = "MAGPIE_PLAN_SECRET_DO_NOT_LEAK_7f3e2d1c";
/** Marker in an ignored fixture file. */
export const IGNORED_SENTINEL = "ignored-data";
/** Goal submitted by planning CLI fixtures. */
export const DEFAULT_GOAL = "Reject impossible dates";
/** File used to confirm that fixture watches report changes. */
export const WATCH_PROBE_FILENAME = ".magpie-watch-positive-control";
/** Expected digest of the ordinary tool definitions fixture. */
export const EXPECTED_TOOLS_SHA256 =
  "f61d08e0ac0e79d92309fb8a0d85dc2719a95a25b32af95293a6bfd9531131bf";
/** Ordered tool names expected on planning model requests. */
export const EXPECTED_TOOL_NAMES = [
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
] as const;
/** One-pixel PNG fixture used to verify image reads. */
export const TINY_PNG_RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
