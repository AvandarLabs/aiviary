import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as waitForDelay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect } from "vitest";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { ScriptedChatStep } from "../../guards/__tests__/cliGuardsHelpers.ts";
import type {
  CliFixture,
  CliServerHandlers,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";

const _execFileAsync = promisify(execFile);

type DraftResponseBarrier = {
  readyPath: string;
  releasePath: string;
};

export const ptyFixtures: CliFixture[] = [];
export const DATES_CHECK_JSON = '[{"id":"dates","command":"pnpm test dates"}]';
export const DEFAULT_GOAL = "Reject impossible dates";

export type PlanReceipt = {
  version: number;
  runId: string;
  decision: "approved" | "declined";
  draftSha256: string;
  source: "terminal" | "flag";
};

export type PlanReviewAssumption = {
  questionId: string;
  optionId: string;
  source: string;
  reason: string;
  changeCondition: string;
};

export type PlanReviewFinding = {
  observation: string;
  path: string;
  line: number;
  excerpt: string;
  citation: string;
};

export type PlanReviewAnswer = {
  questionId: string;
  optionId: string;
  source: string;
};

export type PlanReviewApproach = {
  questionId: string;
  optionId: string;
  source: string;
};

export type PlanReviewScopeLimits = {
  sourceMode: string;
  cwd: string;
  treeDigest: string;
  eligiblePathCount: number;
  omittedListingCount: number;
  excludedListingCount: number;
  omissions: Record<string, number>;
  notes: string[];
};

export type PlanReview = {
  goal: string;
  depth: string;
  assumptions: PlanReviewAssumption[];
  findings: PlanReviewFinding[];
  answers: PlanReviewAnswer[];
  selectedApproach?: PlanReviewApproach;
  baseline: Record<string, unknown>;
  criteria?: Array<{ id: string; statement: string }>;
  exclusions?: string[];
  tasks?: Array<{ id: string; action: string; files: string[] }>;
  targets?: string[];
  checks: Array<{ id: string; command: string }>;
  coverage?: Array<Record<string, unknown>>;
  scopeLimits: PlanReviewScopeLimits;
  draftSha256?: string;
};

export type PlanCliPayload = {
  version: number;
  runId: string;
  state: string;
  questions?: Array<{ id: string }>;
  nextCommand?: string;
  draftSha256?: string;
  receipt?: PlanReceipt;
  review: PlanReview;
};

/** Seeds the shared `src/date.ts` dates example inside `project`. */
export async function seedDatesProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
}

/** Creates the Q1 approach question recommending option B. */
function _createApproachQuestion(): Record<string, unknown> {
  return {
    id: "Q1",
    kind: "approach",
    prompt: "How should impossible calendar dates be reported?",
    options: [
      {
        id: "A",
        label: "Throw an exception",
        consequences: "Callers must wrap parseDate in try/catch.",
      },
      {
        id: "B",
        label: "Return a typed invalid-date result",
        consequences: "Callers handle validation without exceptions.",
      },
    ],
    recommendedOptionId: "B",
    recommendationReason: "Matches existing non-throwing null convention.",
    changeCondition: "Switch to throwing if callers expect fatal failures.",
  };
}

/** Creates the Q2 leap-year clarification question recommending option A. */
function _createLeapYearQuestion(): Record<string, unknown> {
  return {
    id: "Q2",
    kind: "clarification",
    prompt: "Should leap-year checks enforce Gregorian century rules?",
    options: [
      {
        id: "A",
        label: "Enforce full Gregorian leap rules",
        consequences: "Rejects 1900-02-29 while accepting 2000-02-29.",
      },
      {
        id: "B",
        label: "Check divisible by 4 only",
        consequences: "Simpler logic but misclassifies century years.",
      },
    ],
    recommendedOptionId: "A",
    recommendationReason: "Standard ISO-8601 calendars use Gregorian rules.",
    changeCondition: "Use simpler rule only for legacy Julian inputs.",
  };
}

/** Builds a valid `full` exploration JSON string recommending B on Q1. */
export function buildFullExplorationJson(): string {
  return JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser currently returns null for invalid inputs.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [_createApproachQuestion(), _createLeapYearQuestion()],
  });
}

/** Builds a valid `standard` exploration JSON string with zero questions. */
export function buildStandardExplorationJson(): string {
  return JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser returns null on line 1.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [],
  });
}

/** Builds a valid joint spec and implementation plan JSON string. */
export function buildDraftJson(useDatesCheck: boolean): string {
  const link = useDatesCheck
    ? { criterionId: "C1", checkId: "dates" }
    : {
        criterionId: "C1",
        manual: {
          steps: "Call parseDate('2026-02-30') in node.",
          expected: "Returns invalid-date result.",
        },
      };
  return JSON.stringify({
    version: 1,
    spec: {
      goal: DEFAULT_GOAL,
      criteria: [
        {
          id: "C1",
          statement: "February 30 returns an invalid-date result.",
        },
      ],
      exclusions: ["Do not add timezone parsing in this change."],
    },
    plan: {
      tasks: [
        {
          id: "T1",
          action: "Validate calendar month length in src/date.ts.",
          files: ["src/date.ts"],
          links: [link],
        },
      ],
    },
  });
}

/** Waits for the driver's release marker within the held reply's deadline. */
async function _waitForDraftRelease(
  options: Readonly<{ releasePath: string; deadline: number }>,
): Promise<void> {
  try {
    await access(options.releasePath);
    return;
  } catch (error: unknown) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw error;
    }
  }
  if (Date.now() >= options.deadline) {
    throw new Error(
      "Timed out waiting for the PTY driver to release the draft.",
    );
  }
  await waitForDelay(10);
  await _waitForDraftRelease(options);
}

/** Optionally holds the actual draft response until queued keys are sent. */
function _createDraftReplyStep(
  options: Readonly<{
    useDatesCheck: boolean;
    draftBarrier?: Readonly<DraftResponseBarrier>;
  }>,
): ScriptedChatStep {
  return async (request) => {
    if (options.draftBarrier !== undefined) {
      await writeFile(options.draftBarrier.readyPath, "ready\n");
      await _waitForDraftRelease({
        releasePath: options.draftBarrier.releasePath,
        deadline: Date.now() + 30_000,
      });
    }
    return createTextReplyStep(buildDraftJson(options.useDatesCheck))(request);
  };
}

/** Creates standard-depth replies with an optional external draft barrier. */
export function createStandardChatHandlers(
  options: Readonly<{
    callId: string;
    useDatesCheck: boolean;
    draftBarrier?: Readonly<DraftResponseBarrier>;
  }>,
): CliServerHandlers {
  return {
    chat: createScriptedChatHandler([
      createToolCallStep(
        makeReadToolCallFromOptions({
          id: options.callId,
          path: "src/date.ts",
        }),
      ),
      createTextReplyStep(buildStandardExplorationJson()),
      _createDraftReplyStep(options),
    ]),
  };
}

/** Parses exactly one JSON line from stdout. */
export function parseSingleStdoutPayload(stdout: string): PlanCliPayload {
  const lines = stdout
    .trimEnd()
    .split("\n")
    .filter((line) => {
      return line.length > 0;
    });
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "") as PlanCliPayload;
}

/** Computes SHA-256 hex digest over raw bytes of `filePath`. */
export async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/** Strips run-specific digests so PTY and pipe reviews compare semantically. */
export function stripRunMetadata(
  review: Readonly<PlanReview>,
): Record<string, unknown> {
  const { draftSha256: _ignoredDraft, scopeLimits, ...rest } = review;
  const { treeDigest: _ignoredTree, ...semanticScope } = scopeLimits;
  return {
    ...rest,
    scopeLimits: semanticScope,
  };
}

/** Asserts PTY telemetry completed cleanly and restored terminal flags. */
export function assertCleanPtyTelemetry(result: Readonly<RunCliResult>): void {
  expect(result.timedOut).toBe(false);
  expect(result.pty).toBeDefined();
  expect(result.pty?.scriptError).toBeUndefined();
  expect(result.pty?.termiosRestored).toBe(true);
  expect(result.pty?.termiosAfter).toEqual(result.pty?.termiosBefore);
}

/** Asserts loopback reached nested launcher & pinned pi with no extra net. */
export function assertLoopbackReachedNestedEngine(
  result: Readonly<RunCliResult>,
): void {
  const planChildSpawns = result.spawns.filter((record) => {
    return (
      record.role === "wrapper" && record.args.includes("--magpie-plan-rpc")
    );
  });
  const piChildSpawns = result.spawns.filter((record) => {
    return (
      record.role === "child" &&
      record.args.some((arg) => {
        return arg.includes("pi-coding-agent");
      })
    );
  });
  expect(planChildSpawns).toHaveLength(1);
  expect(piChildSpawns.length).toBeGreaterThanOrEqual(1);
  expect(
    result.requests.some((request) => {
      return request.path === "/api/tags";
    }),
  ).toBe(true);
  expect(
    result.requests.some((request) => {
      return request.path === "/api/show";
    }),
  ).toBe(true);
  expect(
    result.requests.some((request) => {
      return request.path === "/api/ps";
    }),
  ).toBe(true);
  expect(result.unexpectedRequests).toEqual([]);
  expect(result.sinkHits).toBe(0);
}

/** Lists live OS processes whose argv references `marker`. */
export async function findLiveProcessesByArgMarker(
  marker: string,
): Promise<string[]> {
  const output = await _execFileAsync("ps", ["-Ao", "pid=,args="], {
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return output.stdout
    .split("\n")
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line.length > 0 && line.includes(marker);
    });
}

/** Runs Stage 1 exploration in pipe mode for full-depth parity checks. */
