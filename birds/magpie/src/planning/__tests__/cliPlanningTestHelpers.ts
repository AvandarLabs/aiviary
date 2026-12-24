import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { runPlanning } from "../runPlanning/runPlanning.ts";

/** CLI workspaces tracked for cleanup between planning tests. */
export const cliPlanningFixtures: CliFixture[] = [];

/** Check declaration for the PTY fixture workspace. */
export const DATES_CHECK_JSON = '[{"id":"dates","command":"pnpm test dates"}]';
/** Check declaration for a fixture whose command succeeds. */
export const PASSING_CHECK_JSON =
  '[{"id":"dates","command":"test -s src/date.ts"}]';

/** Overrides for a full-depth exploration fixture record. */
export type FullExplorationJsonOptions = {
  path?: string;
  optionBLabel?: string;
  optionBConsequences?: string;
  reason?: string;
  changeCondition?: string;
};

/** CLI result emitted when a full-depth run needs answers. */
export type ExploreCliPayload = {
  version: number;
  runId: string;
  state: string;
  questions: Array<{ id: string }>;
  nextCommand: string;
  draftSha256?: string;
  receipt?: unknown;
  review: {
    depth: string;
    goal: string;
    checks: Array<{ id: string; command: string }>;
  };
};

/** Review fields asserted after draft publication. */
export type DraftReviewSummary = {
  goal: string;
  assumptions: Array<{
    questionId: string;
    optionId: string;
    source: string;
  }>;
  selectedApproach?: { optionId: string; source: string };
  baseline: { status: string; message?: string };
  checks: Array<{ id: string; command: string }>;
  coverage: Array<{
    criterionId: string;
    taskId: string;
    checkId?: string;
  }>;
};

/** CLI result emitted for a pending planning draft. */
export type DraftCliPayload = {
  version: number;
  runId: string;
  state: string;
  draftSha256: string;
  nextCommand: string;
  receipt?: unknown;
  review: DraftReviewSummary;
};

/** Receipt fields asserted for an approved draft. */
export type ApprovedReceiptPayload = {
  decision: string;
  draftSha256: string;
  source: string;
  runId: string;
};

/** CLI result emitted after approving a planning draft. */
export type ApprovedCliPayload = {
  state: string;
  draftSha256: string;
  receipt: ApprovedReceiptPayload;
};

/** Draft result fields asserted for the standard depth. */
export type StandardDraftCliPayload = {
  runId: string;
  state: string;
  draftSha256: string;
  receipt?: unknown;
  review: { goal: string; depth: string; selectedApproach?: unknown };
};

/** Seeds the shared `src/date.ts` dates example inside `project`. */
export async function seedDatesProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
}

/** Creates the Q1 approach comparison question recommending option B. */
export function createApproachQuestion(
  options?: Readonly<FullExplorationJsonOptions>,
): Record<string, unknown> {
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
        label: options?.optionBLabel ?? "Return a typed invalid-date result",
        consequences:
          options?.optionBConsequences ??
          "Callers handle validation without exceptions.",
      },
    ],
    recommendedOptionId: "B",
    recommendationReason:
      options?.reason ?? "Matches existing non-throwing null convention.",
    changeCondition:
      options?.changeCondition ??
      "Switch to throwing if callers expect fatal parser failures.",
  };
}

/** Creates the Q2 Gregorian leap-year clarification question. */
export function createLeapYearQuestion(): Record<string, unknown> {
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

/** Builds a valid `full` exploration response recommending B on Q1. */
export function buildFullExplorationJson(
  options?: Readonly<FullExplorationJsonOptions>,
): string {
  const citedPath = options?.path ?? "src/date.ts";
  return JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser currently returns null for invalid inputs.",
        path: citedPath,
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [createApproachQuestion(options), createLeapYearQuestion()],
  });
}

/** Builds a valid `standard` exploration response with zero questions. */
export function buildStandardZeroQuestionsJson(): string {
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

/** Builds a valid joint spec and plan response referencing optional checks. */
export function buildDraftJson(options: {
  goal: string;
  useDatesCheck: boolean;
}): string {
  const link = options.useDatesCheck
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
      goal: options.goal,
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

/** Computes raw SHA-256 hex digest over a file on disk. */
export async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/** Captures stdout/stderr writes during one direct `runPlanning` call. */
export async function captureDirectRunPlanning(
  options: Parameters<typeof runPlanning>[0],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    });
  try {
    const code = await runPlanning(options);
    return {
      code,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}
