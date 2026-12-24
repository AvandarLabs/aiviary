import { readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect } from "vitest";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  isRecord,
  listGuardRunDirectories,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type {
  CliEndpointHandler,
  CliFixture,
  CliHttpRequest,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { estimateChatPayloadTokens } from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";
import { readChatMessageText } from "./cliPlanningSafetyAssertHelpers.ts";
import {
  DEFAULT_GOAL,
  EXPECTED_TOOLS_SHA256,
  EXPECTED_TOOL_NAMES,
} from "./cliPlanningSafetyFixtures.ts";
import type {
  ComputeStageWireMetricsOptions,
  FindNonHarnessEventsOptions,
  FixtureTreeSnapshot,
  SeededM5Baseline,
  StageWireMetrics,
  WatchEventRecord,
  WireSchemaShape,
} from "./cliPlanningSafety.types.ts";
import { sha256 } from "./cliPlanningSafetyWatchHelpers/cliPlanningSafetyWatchHelpers.ts";

/** Reads the system prompt and tool definitions from a model request. */
export function extractWireShape(body: unknown): {
  systemMessages: Array<Record<string, unknown>>;
  firstUserText: string;
  tools: unknown;
} {
  const record = isRecord(body) ? body : {};
  const rawMessages = Array.isArray(record["messages"])
    ? record["messages"].filter(isRecord)
    : [];
  const systemMessages = rawMessages.filter((message) => {
    return message["role"] === "system" || message["role"] === "developer";
  });
  const firstUser = rawMessages.find((message) => {
    return message["role"] === "user";
  });
  return {
    systemMessages,
    firstUserText: readChatMessageText(firstUser),
    tools: record["tools"],
  };
}

/** Counts unique assistant `read` tool calls captured across chat bodies. */
function _countObservedReadToolCalls(
  requests: readonly CliHttpRequest[],
): number {
  const readCallIds = new Set<string>();
  requests.forEach((request) => {
    const body = isRecord(request.body) ? request.body : {};
    const messages = Array.isArray(body["messages"])
      ? body["messages"].filter(isRecord)
      : [];
    messages.forEach((message) => {
      if (message["role"] !== "assistant") {
        return;
      }
      const toolCalls = Array.isArray(message["tool_calls"])
        ? message["tool_calls"].filter(isRecord)
        : [];
      toolCalls.forEach((toolCall) => {
        const toolFunction = isRecord(toolCall["function"])
          ? toolCall["function"]
          : undefined;
        if (
          toolFunction?.["name"] === "read" &&
          typeof toolCall["id"] === "string"
        ) {
          readCallIds.add(toolCall["id"]);
        }
      });
    });
  });
  return readCallIds.size;
}

/** Computes observed wire metrics for one planning stage's chat requests. */
export function computeStageWireMetrics(
  options: Readonly<ComputeStageWireMetricsOptions>,
): StageWireMetrics {
  const firstBody = options.requests[0]?.body;
  const firstShape = extractWireShape(firstBody);
  const userMessageBytes = Buffer.byteLength(firstShape.firstUserText, "utf8");
  const estimatedTokens = estimateChatPayloadTokens(firstBody);
  const ordinaryEstimatedTokens = estimateChatPayloadTokens(
    options.ordinaryBody,
  );
  const observedInputTokens = options.requests.reduce((total, request) => {
    return total + estimateChatPayloadTokens(request.body);
  }, 0);
  return {
    userMessageBytes,
    addedUserBytesVsOrdinary: userMessageBytes - options.ordinaryUserBytes,
    estimatedTokens,
    estimatedDeltaVsOrdinary: estimatedTokens - ordinaryEstimatedTokens,
    observedInputTokens,
    turns: options.requests.length,
    reads: _countObservedReadToolCalls(options.requests),
    elapsedMs: options.elapsedMs,
  };
}

/** Builds a check command that increments `hitLog` outside the workspace. */
export function makeCountedCheckCommand(
  options: Readonly<{ hitLog: string; shouldPass: boolean }>,
): string {
  const exitCode = options.shouldPass ? 0 : 1;
  return `node -e 'require("node:fs").appendFileSync(${JSON.stringify(options.hitLog)},"hit\\n"); process.exit(${exitCode});'`;
}

/** Counts newline-delimited hits logged in `hitLog`. */
export async function countLogLines(hitLog: string): Promise<number> {
  const text = await readFile(hitLog, "utf8").catch(() => {
    return "";
  });
  return text.split("\n").filter((line) => {
    return line.length > 0;
  }).length;
}

/** Creates a minimal valid standard-depth chat handler for drift tests. */
export function createMinimalStandardChatHandler(): CliEndpointHandler {
  const exploration = JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser returns null.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [],
  });
  const draft = JSON.stringify({
    version: 1,
    spec: {
      goal: DEFAULT_GOAL,
      criteria: [{ id: "C1", statement: "Reject Feb 30." }],
      exclusions: ["No timezone parsing."],
    },
    plan: {
      tasks: [
        {
          id: "T1",
          action: "Validate dates.",
          files: ["src/date.ts"],
          links: [
            { criterionId: "C1", manual: { steps: "Test.", expected: "Bad." } },
          ],
        },
      ],
    },
  });
  const readCall = makeReadToolCallFromOptions({
    id: "call_drift_watch_read",
    path: "src/date.ts",
  });
  return createScriptedChatHandler([
    createToolCallStep(readCall),
    createTextReplyStep(exploration),
    createTextReplyStep(draft),
  ]);
}

/** Filters watcher events to any event outside the allowed harness edit. */
export async function findNonHarnessWatchEvents(
  options: Readonly<FindNonHarnessEventsOptions>,
): Promise<WatchEventRecord[]> {
  const canonicalFile = await realpath(options.allowedFilePath);
  const canonicalDir = await realpath(options.allowedDirPath);
  const checked = await Promise.all(
    options.events.map(async (event) => {
      const canonicalTarget = await realpath(event.target).catch(() => {
        return event.target;
      });
      const matchesFile = canonicalTarget === canonicalFile;
      const matchesDir =
        canonicalTarget === canonicalDir &&
        (event.filename === undefined ||
          event.filename === options.allowedFileName);
      return matchesFile || matchesDir ? undefined : event;
    }),
  );
  return checked.filter((item): item is WatchEventRecord => {
    return item !== undefined;
  });
}

/** Asserts only `src/date.ts` changed while all other entries stayed intact. */
export function assertOnlyDriftTargetChanged(
  options: Readonly<{
    before: Readonly<FixtureTreeSnapshot>;
    after: Readonly<FixtureTreeSnapshot>;
    expectedContent: string;
  }>,
): void {
  const { before, after, expectedContent } = options;
  expect(after.gitHead).toBe(before.gitHead);
  expect(after.entries["src/date.ts"]?.sha256).toBe(sha256(expectedContent));
  const {
    "src/date.ts": _beforeDate,
    src: _beforeSrc,
    ...beforeOther
  } = before.entries;
  const {
    "src/date.ts": _afterDate,
    src: _afterSrc,
    ...afterOther
  } = after.entries;
  expect(afterOther).toEqual(beforeOther);
}

/** Creates Stage 1 full-depth chat handler with one approach question. */
export function createOneQuestionFullExploreHandler(
  callId: string,
): CliEndpointHandler {
  return createScriptedChatHandler([
    createToolCallStep(
      makeReadToolCallFromOptions({ id: callId, path: "src/date.ts" }),
    ),
    createTextReplyStep(
      JSON.stringify({
        version: 1,
        findings: [
          {
            observation: "Date parser returns null.",
            path: "src/date.ts",
            line: 1,
            excerpt: "return null",
          },
        ],
        questions: [
          {
            id: "Q1",
            kind: "approach",
            prompt: "How should invalid dates be reported?",
            options: [
              { id: "A", label: "Throw", consequences: "Exceptions." },
              { id: "B", label: "Typed error", consequences: "Safe." },
            ],
            recommendedOptionId: "B",
            recommendationReason: "Non-throwing.",
            changeCondition: "Switch if callers throw.",
          },
        ],
      }),
    ),
  ]);
}

/** Runs a historical baseline fixture and returns run ID, hits, and bytes. */
export async function seedRealM5Baseline(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    checksJson: string;
    hitLog: string;
  }>,
): Promise<SeededM5Baseline> {
  const m5Run = await options.fixture.runCli({
    args: ["--no-session", "-p", "OK", "--magpie-checks", options.checksJson],
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep("CLAIM_1"),
        createTextReplyStep("CLAIM_2"),
        createTextReplyStep("CLAIM_3"),
      ]),
    },
  });
  expect(m5Run.code).toBe(1);
  const guardDirs = await listGuardRunDirectories(options.fixture.birdHome);
  expect(guardDirs).toHaveLength(1);
  const sourceId = basename(guardDirs[0] ?? "").slice("run-".length);
  const hitsAfterM5 = await countLogLines(options.hitLog);
  expect(hitsAfterM5).toBeGreaterThanOrEqual(2);
  const ledgerPath = join(
    options.fixture.birdHome,
    "guards",
    `run-${sourceId}`,
    "ledger.jsonl",
  );
  return {
    sourceId,
    guardDirs,
    hitsAfterM5,
    ledgerPath,
    ledgerBytes: await readFile(ledgerPath),
  };
}

/** Asserts identical system message, tools hash, and ordered tool names. */
export function assertWireSchemaParity(
  options: Readonly<{
    actualBody: unknown;
    ordinaryShape: Readonly<WireSchemaShape>;
  }>,
): void {
  expect(options.ordinaryShape.systemMessages.length).toBeGreaterThan(0);
  const actualShape = extractWireShape(options.actualBody);
  expect(actualShape.systemMessages).toEqual(
    options.ordinaryShape.systemMessages,
  );
  expect(actualShape.tools).toEqual(options.ordinaryShape.tools);
  expect(sha256(JSON.stringify(actualShape.tools))).toBe(EXPECTED_TOOLS_SHA256);
  const rawTools = Array.isArray(actualShape.tools)
    ? actualShape.tools.filter(isRecord)
    : [];
  expect(
    rawTools.map((tool) => {
      const toolFunction = tool["function"];
      return isRecord(toolFunction) ? toolFunction["name"] : undefined;
    }),
  ).toEqual([...EXPECTED_TOOL_NAMES]);
}

/** Runs Stage 2 drafting for wire parity checks and returns its metrics. */
