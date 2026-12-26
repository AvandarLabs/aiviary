import { expect } from "vitest";
import {
  createTextReplyStep,
  createToolCallStep,
  isRecord,
  makeReadToolCallFromOptions,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { PlanTask } from "../../planning/records/records.types.ts";
import type {
  CliFixture,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import {
  buildReviewResponse,
  createRawFinding,
} from "../review/__tests__/reviewTestHelpers.ts";
import type { RawFinding } from "../review/reviewSchemas/reviewSchemas.ts";
import { readBuild } from "../store/storeHelpers/storeHelpers.ts";
import {
  DATE_TEST,
  DATE_TEST_SOURCE,
  createDeliveryProject,
  createWriteTurns,
  type DeliveryProject,
} from "./cliDeliveryTestHelpers.ts";

/** What T1 leaves: the check passes, but two bugs are left to find. */
export const BUILT_SOURCE = "fixed\nbug one\nbug two\n";

/** Content of the file that the `types` check protects. */
export const TYPES_SOURCE = "typed\n";

/** Check that passes until a fix breaks `src/types.ts`. */
const _TYPES_CHECK: Check = {
  id: "types",
  command: `node -e 'process.exit(require("node:fs").readFileSync("src/types.ts", "utf8").includes("typed") ? 0 : 1)'`,
};

const _TASKS: PlanTask[] = [
  {
    id: "T1",
    action: "Fix the date.",
    files: ["src/date.ts"],
    links: [
      { criterionId: "C1", checkId: "dates" },
      { criterionId: "C2", checkId: "types" },
    ],
  },
];

/** Turns of a model that builds the only task and leaves both bugs. */
export const BUILD_TURNS: ScriptedChatStep[] = createWriteTurns({
  path: "src/date.ts",
  content: BUILT_SOURCE,
});

/** Creates a project with a one-task plan, whose files a review can fault. */
export async function createRoundsProject(
  options: Readonly<{
    tracked: CliFixture[];
    extraChecks?: readonly Check[];
    /** Extra files by path relative to the project. */
    files?: Readonly<Record<string, string>>;
  }>,
): Promise<DeliveryProject> {
  const { tracked, extraChecks = [], files = {} } = options;
  return createDeliveryProject({
    tracked,
    checks: [DATE_TEST, _TYPES_CHECK, ...extraChecks],
    tasks: _TASKS,
    files: {
      "test/date.test.mjs": DATE_TEST_SOURCE,
      "src/types.ts": TYPES_SOURCE,
      ...files,
    },
  });
}

/** Creates a finding about one line, whose command fails while it is there. */
export function createBugFinding(
  options: Readonly<{
    bug: "bug one" | "bug two";
    overrides?: Readonly<Partial<RawFinding>>;
  }>,
): RawFinding {
  const { bug, overrides = {} } = options;
  return createRawFinding({
    title: `The code still has ${bug}`,
    path: "src/date.ts",
    line: bug === "bug one" ? 2 : 3,
    excerpt: bug,
    command: `node -e 'if (require("node:fs").readFileSync("src/date.ts", "utf8").includes("${bug}")) { console.log("Found ${bug}."); process.exit(1); }'`,
    ...overrides,
  });
}

/** Creates the turns of a reviewer that reads the source and reports. */
export function createReviewTurns(
  findings: readonly RawFinding[],
): ScriptedChatStep[] {
  return [
    createToolCallStep(
      makeReadToolCallFromOptions({ id: "call_read", path: "src/date.ts" }),
    ),
    createTextReplyStep(buildReviewResponse(findings)),
  ];
}

/** Creates the turns of a model that replaces the source file. */
export function createSourceTurns(content: string): ScriptedChatStep[] {
  return createWriteTurns({ path: "src/date.ts", content });
}

/** Returns the text of the last message of a request, if a person sent it. */
function _readPrompt(body: unknown): string {
  const messages = isRecord(body) ? body["messages"] : undefined;
  const lastMessage: unknown = Array.isArray(messages)
    ? messages.at(-1)
    : undefined;
  return isRecord(lastMessage) && lastMessage["role"] === "user"
    ? JSON.stringify(lastMessage["content"])
    : "";
}

/** Lists the prompts that hold a marker such as `FIX_DATA=`. */
export function findPrompts(
  options: Readonly<{
    run: Readonly<RunCliResult>;
    marker: "REVIEW_DATA=" | "FIX_DATA=";
  }>,
): string[] {
  const { run, marker } = options;
  return run.chatRequests
    .map((request) => {
      return _readPrompt(request.body);
    })
    .filter((prompt) => {
      return prompt.includes(marker);
    });
}

/** Reads the saved record of a build. */
export async function readRecord(
  options: Readonly<{ project: Readonly<DeliveryProject>; buildId: string }>,
): Promise<BuildRecord> {
  const { project, buildId } = options;
  const { record } = await readBuild({ scope: project.scope, buildId });
  return record;
}

/** Requires that a build has nothing left to undo or to settle. */
export function expectSettled(record: Readonly<BuildRecord>): void {
  expect(record).toMatchObject({ state: "ready", isTreeSaved: true });
  expect(record.pendingUndo).toBeUndefined();
  expect(record.rounds.at(-1)?.endReason).toBeDefined();
}
