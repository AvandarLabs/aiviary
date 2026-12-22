import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  makeDeclarationDigestFromChecks,
  type Check,
} from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  parseDraft,
  parseExploration,
  type Draft,
  type Finding,
  type PlanningDepth,
  type Question,
} from "../../records/recordsHelpers.ts";
import type { PlanDeclarations } from "../store.types.ts";

/** Shared single `dates` check list used across store and decision tests. */
export const DATES_CHECK: readonly Check[] = [
  { id: "dates", command: "pnpm test dates" },
];

/** Pinned declarations fixture containing the single `dates` check. */
export const DATES_DECLARATIONS: PlanDeclarations = {
  checks: [{ id: "dates", command: "pnpm test dates" }],
  declarationDigest: makeDeclarationDigestFromChecks(DATES_CHECK),
};

/** Pinned declarations fixture containing zero declared checks. */
export const EMPTY_DECLARATIONS: PlanDeclarations = {
  checks: [],
  declarationDigest: makeDeclarationDigestFromChecks([]),
};

/** Shared goal text for planning store and decision fixtures. */
export const PLAN_GOAL =
  "Reject impossible calendar dates such as February 30.";

/** Fixed ISO-8601 clock timestamp for deterministic serialization tests. */
export const FIXED_NOW = "2026-12-22T01:00:00.000Z";

/** Writes the shared dates fixture file (`src/date.ts` line 1). */
export async function writeDatesFile(cwd: string): Promise<string> {
  const srcDir = join(cwd, "src");
  await mkdir(srcDir, { recursive: true });
  const datePath = join(srcDir, "date.ts");
  await writeFile(datePath, "return null\n", "utf8");
  return datePath;
}

/** Returns `true` when `targetPath` exists without following links. */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Computes lowercase hex SHA-256 over raw file bytes on disk. */
export async function hashFileBytes(filePath: string): Promise<string> {
  const rawBytes = await readFile(filePath);
  return createHash("sha256").update(rawBytes).digest("hex");
}

/** Builds a validated exploration payload for `full` or `standard` depth. */
export function makeExplorationFixture(depth: PlanningDepth): {
  findings: Finding[];
  questions: Question[];
} {
  const questions =
    depth === "full"
      ? [
          {
            id: "Q1",
            kind: "approach",
            prompt: "How should invalid calendar dates be reported?",
            options: [
              {
                id: "A",
                label: "Throw RangeError",
                consequences: "Callers must catch exceptions.",
              },
              {
                id: "B",
                label: "Return typed invalid-date result",
                consequences: "Callers inspect explicit result variants.",
              },
            ],
            recommendedOptionId: "B",
            recommendationReason: "Typed results stay explicit across callers.",
            changeCondition: "Switch to throwing if callers require throws.",
          },
          {
            id: "Q2",
            kind: "clarification",
            prompt:
              "Should leap-year checks support four-digit Gregorian rules?",
            options: [
              {
                id: "A",
                label: "Apply full Gregorian leap-year rules",
                consequences: "Handles century years accurately.",
              },
              {
                id: "B",
                label: "Only check divisibility by four",
                consequences: "Misses century exceptions like 1900.",
              },
            ],
            recommendedOptionId: "A",
            recommendationReason: "Standard Gregorian rules avoid 1900 bugs.",
            changeCondition: "Simplify only for non-Gregorian calendars.",
          },
        ]
      : [];
  const parsed = parseExploration({
    depth,
    text: JSON.stringify({
      version: 1,
      findings: [
        {
          observation: "parseDate returns null without checking day bounds.",
          path: "src/date.ts",
          line: 1,
          excerpt: "return null",
        },
      ],
      questions,
    }),
  });
  return { findings: parsed.findings, questions: parsed.questions };
}

/** Builds a validated draft fixture referencing `src/date.ts` and `dates`. */
export function makeDraftFixture(
  options: Readonly<{
    goal?: string;
    useDeclaredCheck?: boolean;
    extraFile?: string;
  }> = {},
): Draft {
  const useDeclaredCheck = options.useDeclaredCheck ?? true;
  const firstFiles =
    options.extraFile === undefined
      ? ["src/date.ts", "test/date.test.ts"]
      : ["src/date.ts", options.extraFile];
  const firstLink = useDeclaredCheck
    ? { criterionId: "C1", checkId: "dates" }
    : {
        criterionId: "C1",
        manual: {
          steps: "Call parseDate with 2026-02-30.",
          expected: "Returns invalid-date result.",
        },
      };
  return parseDraft({
    checkIds: useDeclaredCheck ? ["dates"] : [],
    text: JSON.stringify({
      version: 1,
      spec: {
        goal: options.goal ?? PLAN_GOAL,
        criteria: [
          {
            id: "C1",
            statement: "February 30 returns an invalid-date result.",
          },
          {
            id: "C2",
            statement: "Valid calendar dates parse cleanly.",
          },
        ],
        exclusions: ["Do not add timezone conversion or locale formatting."],
      },
      plan: {
        tasks: [
          {
            id: "T1",
            action: "Validate calendar day ranges in parseDate.",
            files: firstFiles,
            links: [firstLink],
          },
          {
            id: "T2",
            action: "Verify valid and invalid date cases in unit tests.",
            files: ["test/date.test.ts"],
            links: [
              {
                criterionId: "C2",
                manual: {
                  steps: "Run date parser against 2026-02-28.",
                  expected: "Returns valid parsed date.",
                },
              },
            ],
          },
        ],
      },
    }),
  });
}

/** Wraps a `FileHandle` with custom `write` and/or `sync` fault hooks. */
export function wrapFileHandle(
  options: Readonly<{
    handle: FileHandle;
    onWrite?: FileHandle["write"];
    onSync?: () => Promise<void>;
  }>,
): FileHandle {
  const { handle, onWrite, onSync } = options;
  return new Proxy(handle, {
    get(target, property, receiver) {
      if (property === "write" && onWrite !== undefined) {
        return onWrite;
      }
      if (property === "sync" && onSync !== undefined) {
        return onSync;
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
