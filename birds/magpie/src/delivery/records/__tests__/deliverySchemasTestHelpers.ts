import {
  GUARD_RUN_ID,
  createBuildBeforeReview,
  createFinding,
  createRound,
  createRows,
  createTreeState,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord, RoundRecord } from "../delivery.types.ts";
import { BUILD_RECORD_SCHEMA } from "../deliverySchemas.ts";

/** Creates two ended rounds that fill every optional field. */
function _createEndedRounds(): RoundRecord[] {
  return [
    createRound({
      status: "ended",
      findings: [
        createFinding({ id: "R1F1", status: "fixed" }),
        createFinding({
          id: "R1F2",
          status: "unverified",
          criterionId: undefined,
          reason: "The command passed.",
        }),
      ],
      leftOutOfDiff: ["assets/logo.png"],
    }),
    createRound({
      round: 2,
      status: "ended",
      endReason: "No finding could be reproduced.",
    }),
  ];
}

/** Creates a record that fills every optional field. */
export function createFullBuild(): BuildRecord {
  return createBuildBeforeReview({
    state: "published",
    startGit: {
      branch: "main",
      head: "e".repeat(40),
      indexSha256: "f".repeat(64),
      dirtyPaths: ["notes.md"],
    },
    base: "main",
    remote: "origin",
    rounds: _createEndedRounds(),
    handEdits: [
      {
        acceptedAt: "2026-12-24T09:00:00.000Z",
        source: "hand",
        changes: [{ path: "src/old.ts", change: "deleted" }],
      },
    ],
    finalRows: [
      ...createRows({ dates: 0, types: 0, lint: 0 }),
      { id: "slow", failureKind: "timeout" },
      { id: "fix-R1F1", exitCode: 0 },
    ],
    isRerunDue: false,
    pendingUndo: {
      findingId: "R1F2",
      guardRunId: GUARD_RUN_ID,
      before: createTreeState(),
      after: { files: [], absent: ["src/date.ts"] },
    },
    stop: {
      stage: "T2",
      reason: "The check dates failed.",
      fix: "Fix src/date.ts.\nThen resume the build.",
      failingIds: ["dates"],
    },
    handoffSha256: "a".repeat(64),
    pullRequestUrl: "https://github.com/acme/demo/pull/1",
  });
}

/** Lists the problems the schema finds after `change` edits a full record. */
export function findIssues(
  change: (build: BuildRecord) => void,
): Array<{ code: string; path: string }> {
  const build = structuredClone(createFullBuild());
  change(build);
  const result = BUILD_RECORD_SCHEMA.safeParse(build);
  return (result.error?.issues ?? []).map((issue) => {
    return { code: issue.code, path: issue.path.join(".") };
  });
}

/** Lists each distinct place where the schema finds a problem. */
export function findIssuePaths(change: (build: BuildRecord) => void): string[] {
  const issuePaths = findIssues(change).map((issue) => {
    return issue.path;
  });
  return Array.from(new Set(issuePaths));
}

/** Reads the object at a dotted path of a record. */
export function readPart(
  options: Readonly<{ build: BuildRecord; keys: readonly string[] }>,
): object {
  const { build, keys } = options;
  return keys.reduce<object>((parent, key) => {
    return Reflect.get(parent, key);
  }, build);
}
