import type {
  BuildRecord,
  CheckRow,
  FindingRecord,
  RoundRecord,
  StopRecord,
  TaskRecord,
} from "../records/delivery.types.ts";
import type { CriterionStatus } from "../schedule/schedule.types.ts";

/** A declared check with its results before the first task and at the end. */
export type ReportedCheck = {
  id: string;
  command: string;
  start?: CheckRow;
  final?: CheckRow;
};

/** How one review round went. Its findings are listed on their own. */
export type ReportedRound = Pick<RoundRecord, "round" | "status" | "endReason">;

/** What a build did and proved. The terminal, JSON and `--status` share it. */
export type DeliveryReport = {
  goal: string;
  tasks: TaskRecord[];
  criteria: CriterionStatus[];
  checks: ReportedCheck[];
  reviewRounds: ReportedRound[];
  findings: FindingRecord[];
  handEdits: BuildRecord["handEdits"];
  stop?: StopRecord;
  /** Private folders that hold the build's record, ledgers and snapshots. */
  directories: string[];
  pullRequestUrl?: string;
};

/** The one JSON object that a successful command prints. */
export type DeliveryResult = {
  version: 1;
  buildId: string;
  planId: string;
  state: BuildRecord["state"];
  report: DeliveryReport;
  /** The command that goes on with this build, if there is one. */
  nextCommand?: string;
};
