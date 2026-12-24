import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { Draft } from "../../planning/records/records.types.ts";
import type {
  BuildRecord,
  CheckRow,
  FindingRecord,
} from "../records/delivery.types.ts";
import type {
  CriterionLinkStatus,
  CriterionStatus,
  PlanTaskChecksOptions,
  TaskCheckPlan,
} from "./schedule.types.ts";

/** Collects the IDs of checks that exited 0. */
function _findPassedIds(rows: readonly CheckRow[]): Set<string> {
  return new Set(
    rows.flatMap((row) => {
      return row.exitCode === 0 ? [row.id] : [];
    }),
  );
}

/**
 * Decides which checks one task must pass and which it only records.
 *
 * A linked check gates the last task that links it and every task after that.
 * An unlinked check gates every task if it passed at the start. A check that a
 * later task still links is only measured by the earlier tasks that link it.
 */
export function planChecksForTask(
  options: Readonly<PlanTaskChecksOptions>,
): TaskCheckPlan {
  const { tasks, taskIndex, checks, startRows } = options;
  const linkedIds = tasks.map((task) => {
    return new Set(
      task.links.flatMap((link) => {
        return "checkId" in link ? [link.checkId] : [];
      }),
    );
  });
  const passedAtStart = _findPassedIds(startRows);
  const isGating = (check: Check): boolean => {
    const lastIndex = linkedIds.findLastIndex((ids) => {
      return ids.has(check.id);
    });
    return lastIndex === -1
      ? passedAtStart.has(check.id)
      : lastIndex <= taskIndex;
  };
  return {
    gating: checks.filter(isGating),
    measured: checks.filter((check) => {
      return !isGating(check) && linkedIds[taskIndex]?.has(check.id) === true;
    }),
  };
}

/** Appends `-x` to an ID until no declared check has it. */
function _buildFreeCheckId(id: string, declaredIds: readonly string[]): string {
  return declaredIds.includes(id)
    ? _buildFreeCheckId(`${id}-x`, declaredIds)
    : id;
}

/**
 * Creates the check that runs a finding's command.
 *
 * A command that equals a declared check is that check. Otherwise the ID is
 * `fix-<finding ID>`, extended if the caller already declared it.
 */
export function createCheckFromFinding(
  options: Readonly<{
    finding: Readonly<Pick<FindingRecord, "id" | "command">>;
    checks: readonly Check[];
  }>,
): Check {
  const { finding, checks } = options;
  const declaredCheck = checks.find((check) => {
    return check.command === finding.command;
  });
  const declaredIds = checks.map((check) => {
    return check.id;
  });
  return (
    declaredCheck ?? {
      id: _buildFreeCheckId(`fix-${finding.id}`, declaredIds),
      command: finding.command,
    }
  );
}

/** Creates the checks that prove the fixes kept so far. */
function _createKeptFixChecks(build: Readonly<BuildRecord>): Check[] {
  return build.rounds
    .flatMap((round) => {
      return round.findings;
    })
    .filter((finding) => {
      return finding.status === "fixed";
    })
    .map((finding) => {
      return createCheckFromFinding({ finding, checks: build.checks });
    });
}

/** Keeps the first check for each command, because M5 refuses duplicates. */
function _dropRepeatedCommands(checks: readonly Check[]): Check[] {
  return checks.filter((check, index) => {
    const firstIndex = checks.findIndex((candidate) => {
      return candidate.command === check.command;
    });
    return firstIndex === index;
  });
}

/**
 * Finds the rows of the latest full run: a measurement of every declared check.
 *
 * It reads the steps, so it also sees the rerun after accepted hand edits,
 * which happens later than the post-task run. An interrupted run is skipped.
 */
function _findLatestFullRows(build: Readonly<BuildRecord>): CheckRow[] {
  const latestFullStep = build.steps.findLast((step) => {
    const measuredIds = new Set(
      step.rows.map((row) => {
        return row.id;
      }),
    );
    return (
      step.outcome === "measured" &&
      build.checks.every((check) => {
        return measuredIds.has(check.id);
      })
    );
  });
  return latestFullStep?.rows ?? build.postTaskRows ?? [];
}

/**
 * Lists the checks for one fix, starting with the finding's own command.
 *
 * That command must fail before the model starts. The rest must not break:
 * every declared check that now passes, and the commands of kept fixes.
 */
export function planChecksForFix(
  options: Readonly<{
    finding: Readonly<FindingRecord>;
    build: Readonly<BuildRecord>;
  }>,
): { checks: Check[]; requiresFailing: string } {
  const { finding, build } = options;
  const findingCheck = createCheckFromFinding({
    finding,
    checks: build.checks,
  });
  const passedIds = _findPassedIds(_findLatestFullRows(build));
  const passingChecks = build.checks.filter((check) => {
    return passedIds.has(check.id);
  });
  return {
    checks: _dropRepeatedCommands([
      findingCheck,
      ...passingChecks,
      ..._createKeptFixChecks(build),
    ]),
    requiresFailing: findingCheck.id,
  };
}

/**
 * Finds the checks that no task links and that failed at the start.
 *
 * A build record has no links. Every linked check is due at the last task that
 * links it, so a check that ran for no task has none. A task's own step has the
 * task ID as its label. While one is missing nothing is excused, so a wrong
 * label stops a build instead of hiding a failure.
 */
function _findExcusedIds(build: Readonly<BuildRecord>): Set<string> {
  const taskSteps = build.tasks.map((task) => {
    return build.steps.filter((step) => {
      return step.label === task.taskId;
    });
  });
  const isTaskStepMissing = taskSteps.some((steps) => {
    return steps.length === 0;
  });
  if (isTaskStepMissing) {
    return new Set();
  }
  const taskRows = [
    ...taskSteps.flat().flatMap((step) => {
      return step.rows;
    }),
    ...build.tasks.flatMap((task) => {
      return task.measuredRows;
    }),
  ];
  const requiredIds = new Set([
    ...taskRows.map((row) => {
      return row.id;
    }),
    ..._findPassedIds(build.startRows ?? []),
  ]);
  return new Set(
    build.checks.flatMap((check) => {
      return requiredIds.has(check.id) ? [] : [check.id];
    }),
  );
}

/**
 * Lists the checks of the final run and which of them must pass.
 *
 * It covers every declared check and the command of every kept fix. Only an
 * unlinked check that failed at the start may still fail, and no longer once
 * a kept fix repaired it.
 */
export function planFinalChecks(build: Readonly<BuildRecord>): {
  checks: Check[];
  mustPassIds: string[];
} {
  const keptFixChecks = _createKeptFixChecks(build);
  const excusedIds = _findExcusedIds(build);
  keptFixChecks.forEach((check) => {
    excusedIds.delete(check.id);
  });
  const checks = _dropRepeatedCommands([...build.checks, ...keptFixChecks]);
  return {
    checks,
    mustPassIds: checks.flatMap((check) => {
      return excusedIds.has(check.id) ? [] : [check.id];
    }),
  };
}

/** Lists the evidence that a draft's tasks link to one criterion. */
function _findCriterionLinks(
  options: Readonly<{
    draft: Readonly<Draft>;
    criterionId: string;
    finalRows: readonly CheckRow[];
  }>,
): CriterionLinkStatus[] {
  const { draft, criterionId, finalRows } = options;
  return draft.plan.tasks.flatMap((task) => {
    return task.links.flatMap((link): CriterionLinkStatus[] => {
      if (link.criterionId !== criterionId) {
        return [];
      }
      if (!("checkId" in link)) {
        return [{ taskId: task.id, manual: link.manual }];
      }
      const exitCode = finalRows.find((row) => {
        return row.id === link.checkId;
      })?.exitCode;
      return [
        {
          taskId: task.id,
          checkId: link.checkId,
          ...(exitCode === undefined ? {} : { exitCode }),
        },
      ];
    });
  });
}

/**
 * Derives which criteria the final run proved.
 *
 * A criterion is verified only when it has links and every one is a declared
 * check that exited 0. A manual link or a missing result leaves it unverified.
 */
export function deriveCriterionStatuses(
  options: Readonly<{
    draft: Readonly<Draft>;
    finalRows: readonly CheckRow[];
  }>,
): CriterionStatus[] {
  const { draft, finalRows } = options;
  return draft.spec.criteria.map((criterion) => {
    const links = _findCriterionLinks({
      draft,
      criterionId: criterion.id,
      finalRows,
    });
    return {
      criterionId: criterion.id,
      statement: criterion.statement,
      isVerified:
        links.length > 0 &&
        links.every((link) => {
          return "checkId" in link && link.exitCode === 0;
        }),
      links,
    };
  });
}
