import { join } from "node:path";
import { buildResumeFix } from "../../guards/bindGuards/buildHooksHelpers.ts";
import type { Draft } from "../../planning/records/records.types.ts";
import type { SavedHandoff } from "../handoff/handoff.types.ts";
import { MAGPIE_BUILD_FLAG } from "../invocationHelpers.ts";
import type { Publication } from "../publish/publish.types.ts";
import type {
  BuildRecord,
  CheckRow,
  StepRecord,
} from "../records/delivery.types.ts";
import { buildStageLabel } from "../schedule/buildStageLabel.ts";
import { findNextStage } from "../schedule/findNextStage/findNextStage.ts";
import { deriveCriterionStatuses } from "../schedule/scheduleHelpers/scheduleHelpers.ts";
import type { DeliveryResult, ReportedCheck } from "./report.types.ts";

type CreateDeliveryResultOptions = {
  /** Magpie's private home, which holds the reported folders. */
  birdHome: string;
  record: Readonly<BuildRecord>;
  draft: Readonly<Draft>;
  /** The saved pull request of a ready build, if it has one. */
  savedHandoff?: Readonly<SavedHandoff>;
  /** Progress of a publication that stopped. */
  publication?: Publication;
};

/**
 * Characters that JSON leaves as they are but that can change how a terminal
 * shows text: C1 controls, invisible characters, and direction marks.
 */
const _UNSAFE_JSON_CHARACTERS =
  /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu;

/** Builds the command that goes on with a build. */
export function buildResumeCommand(buildId: string): string {
  return `magpie ${MAGPIE_BUILD_FLAG} --resume ${buildId}`;
}

/**
 * Returns the folder with the ledger and snapshot of a step, if it is known.
 */
export function getGuardRunDirectory(
  options: Readonly<{
    birdHome: string;
    step: Readonly<Pick<StepRecord, "guardRunId">>;
  }>,
): string | undefined {
  const { guardRunId } = options.step;
  return guardRunId === undefined
    ? undefined
    : join(options.birdHome, "guards", `run-${guardRunId}`);
}

/** Lists the private folders that a build has used so far. */
function _listDirectories(
  options: Readonly<CreateDeliveryResultOptions>,
): string[] {
  const { birdHome, record } = options;
  const guardRunDirectories = record.steps.flatMap((step) => {
    return getGuardRunDirectory({ birdHome, step }) ?? [];
  });
  return [
    join(birdHome, "builds", record.buildId),
    ...new Set(guardRunDirectories),
  ];
}

/** Pairs each declared check with its first and its final result. */
function _createReportedChecks(record: Readonly<BuildRecord>): ReportedCheck[] {
  const { checks, startRows = [], finalRows = [] } = record;
  const findRow = (
    options: Readonly<{ rows: readonly CheckRow[]; checkId: string }>,
  ): CheckRow | undefined => {
    const { rows, checkId } = options;
    return rows.find((row) => {
      return row.id === checkId;
    });
  };
  return checks.map(({ id, command }) => {
    return {
      id,
      command,
      start: findRow({ rows: startRows, checkId: id }),
      final: findRow({ rows: finalRows, checkId: id }),
    };
  });
}

/** Builds the command that goes on with a build, if one can. */
function _buildNextCommand(
  options: Readonly<CreateDeliveryResultOptions>,
): string | undefined {
  const { record, savedHandoff } = options;
  const { buildId, state } = record;
  const resumeCommand = buildResumeCommand(buildId);
  if (state === "ready" && savedHandoff !== undefined) {
    return `${resumeCommand} --open-pr ${savedHandoff.sha256}`;
  }
  return state === "stopped" || state === "ready" ? resumeCommand : undefined;
}

/** Creates the result of a build from its saved record and its plan. */
export function createDeliveryResult(
  options: Readonly<CreateDeliveryResultOptions>,
): DeliveryResult {
  const { record, draft, savedHandoff, publication } = options;
  const { buildId, planId, state, tasks, rounds, handEdits, stop } = record;
  return {
    version: 1,
    buildId,
    planId,
    state,
    report: {
      goal: draft.spec.goal,
      tasks,
      criteria: deriveCriterionStatuses({
        draft,
        finalRows: record.finalRows ?? [],
      }),
      checks: _createReportedChecks(record),
      reviewRounds: rounds.map(({ round, status, endReason }) => {
        return { round, status, endReason };
      }),
      findings: rounds.flatMap((round) => {
        return round.findings;
      }),
      handEdits,
      stop,
      directories: _listDirectories(options),
      pullRequestUrl: record.pullRequestUrl,
    },
    ...(state === "ready"
      ? {
          offer: record.offer,
          handoff: savedHandoff?.handoff,
          handoffSha256: savedHandoff?.sha256,
          publication,
        }
      : {}),
    nextCommand: _buildNextCommand(options),
  };
}

/**
 * Turns the record of a build whose process is gone into a stopped one.
 *
 * Only for showing and closing it. The saved record still says `running`.
 */
export function createInterruptedRecord(
  record: Readonly<BuildRecord>,
): BuildRecord {
  return {
    ...record,
    state: "stopped",
    stop: {
      stage: buildStageLabel(findNextStage(record)),
      reason: "The process that ran this build ended without saving why.",
      fix: buildResumeFix(record),
      failingIds: [],
    },
  };
}

/**
 * Formats a result as one line of JSON that is safe to show on a terminal.
 *
 * Saved text can hold characters that hide or reorder what follows them. They
 * are written as `\uXXXX`, which every JSON parser turns back.
 */
export function formatResultAsJson(result: Readonly<DeliveryResult>): string {
  return JSON.stringify(result).replace(
    _UNSAFE_JSON_CHARACTERS,
    (character) => {
      return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
    },
  );
}
