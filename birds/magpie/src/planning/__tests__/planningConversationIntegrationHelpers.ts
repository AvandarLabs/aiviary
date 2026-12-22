import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_AVAILABLE_MEMORY_BYTES } from "../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type {
  CliFixture,
  RpcDriverEvent,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { buildPreloadHref } from "../../runtime/__tests__/cliFixture/cliFixturePreloadHelpers.ts";
import type { PlanningStatusPayload } from "../readPolicy/readPolicy.types.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  parsePlanningStatusText,
} from "../readPolicy/readPolicyStatusHelpers.ts";

/** Fixed 32-hex run ID used across planning conversation integration tests. */
export const PLANNING_CONV_RUN_ID = "0123456789abcdef0123456789abcdef";

/** Fixed 32-hex correlation nonce for planning conversation integration. */
export const PLANNING_CONV_CORRELATION = "abcdef0123456789abcdef0123456789";

/** Seeds the shared dates example and a 20-line paged file in `project`. */
export async function seedPlanningProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
  const pagedLines = Array.from({ length: 20 }, (_unused, index) => {
    return `line-${String(index + 1).padStart(2, "0")}`;
  });
  await writeFile(
    join(project, "src", "paged.ts"),
    `${pagedLines.join("\n")}\n`,
    "utf8",
  );
}

/** Parses an authentic `magpie-plan` `setStatus` event or returns undefined. */
export function parsePlanStatusEvent(
  event: Readonly<RpcDriverEvent>,
): PlanningStatusPayload | undefined {
  if (
    event["type"] !== "extension_ui_request" ||
    event["method"] !== "setStatus" ||
    event["statusKey"] !== MAGPIE_PLAN_STATUS_KEY
  ) {
    return undefined;
  }
  return parsePlanningStatusText(event["statusText"]);
}

/** Recursively awaits natural child exit without closing stdin early. */
export async function waitForRpcDriverExit(
  options: Readonly<{ rpc: RpcSessionDriver; deadlineMs: number }>,
): Promise<void> {
  if (!options.rpc.isAlive() || Date.now() >= options.deadlineMs) {
    return;
  }
  await new Promise((resolveTick) => {
    setTimeout(resolveTick, 25);
  });
  return waitForRpcDriverExit(options);
}

/** Builds a fixture preload `--import` URL for e2e `openConversation`. */
export async function buildConversationPreloadHref(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    logName: string;
    failMagpieReloadMarkerPath?: string;
  }>,
): Promise<string> {
  const preloadHref = pathToFileURL(
    join(options.fixture.root, "cli-preload.mjs"),
  ).href;
  const logPath = join(options.fixture.root, options.logName);
  await writeFile(logPath, "", "utf8");
  return buildPreloadHref({
    logPath,
    role: "wrapper",
    preloadHref,
    ollamaPort: options.fixture.ollamaPort,
    sinkPort: options.fixture.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: DEFAULT_AVAILABLE_MEMORY_BYTES,
    failMagpieReloadMarkerPath: options.failMagpieReloadMarkerPath,
  });
}
