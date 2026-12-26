import type { FrozenDraftRecord } from "../../../planning/store/store.types.ts";
import type {
  BuildRecord,
  FindingRecord,
} from "../../records/delivery.types.ts";
import type {
  CriterionLinkStatus,
  CriterionStatus,
} from "../../schedule/schedule.types.ts";
import { deriveCriterionStatuses } from "../../schedule/scheduleHelpers/scheduleHelpers.ts";
import {
  quoteAsCode,
  textToVisibleLine,
  type TextRedactor,
} from "../quoteTextHelpers/quoteTextHelpers.ts";

/** Longest description. GitHub refuses one above 65,536 characters. */
export const MAX_BODY_LENGTH = 60_000;

const _MAX_TITLE_LENGTH = 72;
const _MAX_SLUG_LENGTH = 40;
const _SHORT_ID_LENGTH = 8;
const _MAX_LISTED_PATHS = 100;

const _CUT_NOTICE =
  "The rest of this description was left out, because it is too long.";

type BodyOptions = {
  build: Readonly<BuildRecord>;
  draft: Readonly<Pick<FrozenDraftRecord, "spec" | "plan" | "assumptions">>;
  draftReasons: readonly string[];
  /** Files of the commit. No list of the description names any other. */
  commitPaths: readonly string[];
  redact: TextRedactor;
};

/** Quotes one text that a model or a person wrote. */
type Quote = (text: string) => string;

/** Builds a title of one line, cut at a word if the goal is longer. */
export function buildHandoffTitle(
  options: Readonly<{ goal: string; redact: TextRedactor }>,
): string {
  const { goal, redact } = options;
  const line = textToVisibleLine(redact(goal)).replaceAll(/ +/g, " ").trim();
  const characters = Array.from(line);
  if (characters.length <= _MAX_TITLE_LENGTH) {
    return line;
  }
  // One character more shows whether a word ends exactly at the limit.
  const titleStart = characters.slice(0, _MAX_TITLE_LENGTH + 1);
  const lastSpaceIndex = titleStart.lastIndexOf(" ");
  return titleStart
    .slice(0, lastSpaceIndex > 0 ? lastSpaceIndex : _MAX_TITLE_LENGTH)
    .join("");
}

/** Names the new branch after the goal and the build. */
export function buildBranchName(
  options: Readonly<{ goal: string; buildId: string }>,
): string {
  const slug = options.goal
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, _MAX_SLUG_LENGTH)
    .replace(/-$/, "");
  return `magpie/${slug === "" ? "change" : slug}-${options.buildId.slice(0, _SHORT_ID_LENGTH)}`;
}

/** Creates a titled section, or nothing for an empty one. */
function _createSection(
  options: Readonly<{ title: string; lines: readonly string[] }>,
): string[] {
  const { title, lines } = options;
  return lines.length === 0 ? [] : [`## ${title}`, "", ...lines, ""];
}

/** Lists paths, and counts those above the limit. */
function _listPaths(
  options: Readonly<{ paths: readonly string[]; quote: Quote }>,
): string[] {
  const { paths, quote } = options;
  const listedPaths = paths.slice(0, _MAX_LISTED_PATHS);
  const numHidden = paths.length - listedPaths.length;
  return [
    ...listedPaths.map((path) => {
      return `- ${quote(path)}`;
    }),
    ...(numHidden === 0 ? [] : [`- And ${numHidden} more.`]),
  ];
}

/** Names a finding with its title and its place in the code. */
function _formatFindingTitle(
  options: Readonly<{ finding: Readonly<FindingRecord>; quote: Quote }>,
): string {
  const { finding, quote } = options;
  const { id, title, path, line } = finding;
  return `- ${id}: ${quote(title)} at ${quote(`${path}:${line}`)}`;
}

/** Formats one open problem with the command that shows it. */
function _formatOpenFinding(
  options: Readonly<{
    finding: Readonly<FindingRecord>;
    build: Readonly<BuildRecord>;
    quote: Quote;
  }>,
): string[] {
  const { finding, build, quote } = options;
  const { checkId, command, expected, observed, reason } = finding;
  const isDeclared = build.checks.some((check) => {
    return check.id === checkId;
  });
  return [
    _formatFindingTitle({ finding, quote }),
    // The commands of declared checks are the person's own.
    isDeclared
      ? `  - Check: ${quote(checkId)}`
      : `  - Command: ${quote(command)}`,
    `  - Expected: ${quote(expected)}`,
    `  - Observed: ${quote(observed)}`,
    ...(reason === undefined ? [] : [`  - Why it is open: ${quote(reason)}`]),
  ];
}

/** Drops the links of later tasks to a check that is already listed. */
function _dropRepeatedChecks(
  links: readonly CriterionLinkStatus[],
): CriterionLinkStatus[] {
  return links.filter((link, index) => {
    const firstIndex = links.findIndex((candidate) => {
      return (
        "checkId" in candidate &&
        "checkId" in link &&
        candidate.checkId === link.checkId
      );
    });
    return firstIndex === -1 || firstIndex === index;
  });
}

/** Formats the rows of one criterion, one per check or manual step. */
function _formatCriterionRows(
  options: Readonly<{ criterion: Readonly<CriterionStatus>; quote: Quote }>,
): string[] {
  const { criterion, quote } = options;
  const { criterionId, statement } = criterion;
  const rows = _dropRepeatedChecks(criterion.links).map((link) => {
    return "checkId" in link
      ? {
          evidence: `Check ${quote(link.checkId)}`,
          isVerified: link.exitCode === 0,
        }
      : {
          evidence: `By hand: ${quote(link.manual.steps)} Expected: ${quote(link.manual.expected)}`,
          isVerified: false,
        };
  });
  const shownRows =
    rows.length === 0 ? [{ evidence: "None", isVerified: false }] : rows;
  return shownRows.map(({ evidence, isVerified }, index) => {
    const name =
      index === 0 ? `${criterionId}: ${quote(statement)}` : criterionId;
    return `| ${name} | ${evidence} | ${isVerified ? "Verified" : "Not verified"} |`;
  });
}

/** Creates the table of criteria and what the final run proved. */
function _createCriteriaTable(options: Readonly<BodyOptions>): string[] {
  const { build, draft, redact } = options;
  const quote: Quote = (text) => {
    return quoteAsCode({ text: redact(text), isInTable: true });
  };
  const criteria = deriveCriterionStatuses({
    draft,
    finalRows: build.finalRows ?? [],
  });
  return [
    "| Criterion | Evidence | Result |",
    "| --- | --- | --- |",
    ...criteria.flatMap((criterion) => {
      return _formatCriterionRows({ criterion, quote });
    }),
  ];
}

/** Lists what the plan assumed because nobody answered. */
function _listAssumptions(
  options: Readonly<{ draft: Readonly<BodyOptions["draft"]>; quote: Quote }>,
): string[] {
  const { draft, quote } = options;
  return draft.assumptions.flatMap((assumption) => {
    const { prompt, label, reason, changeCondition } = assumption;
    return [
      `- ${quote(prompt)} Chosen: ${quote(label)}`,
      `  - Why: ${quote(reason)}`,
      `  - Change it if: ${quote(changeCondition)}`,
    ];
  });
}

/** Lists each path once, without those that the commit does not hold. */
function _keepCommitted(
  options: Readonly<{
    paths: readonly string[];
    commitPaths: readonly string[];
  }>,
): string[] {
  const { paths, commitPaths } = options;
  const commitPathSet = new Set(commitPaths);
  return Array.from(new Set(paths)).filter((path) => {
    return commitPathSet.has(path);
  });
}

/** Lists the files that a person changed and accepted during the build. */
function _listHandEdits(
  options: Readonly<
    Pick<BodyOptions, "build" | "commitPaths"> & { quote: Quote }
  >,
): string[] {
  const { build, commitPaths, quote } = options;
  const listPaths = (source: "hand" | "unknown"): string[] => {
    const paths = build.handEdits.flatMap((edit) => {
      return edit.source === source
        ? edit.changes.map((change) => {
            return change.path;
          })
        : [];
    });
    return _keepCommitted({ paths, commitPaths });
  };
  const handPaths = listPaths("hand");
  const unknownPaths = listPaths("unknown").filter((path) => {
    return !handPaths.includes(path);
  });
  return [
    ..._listPaths({ paths: handPaths, quote }),
    ..._listPaths({ paths: unknownPaths, quote }).map((line) => {
      return `${line} (accepted, but nobody knows who changed it)`;
    }),
  ];
}

/**
 * Lists the files that a task changed outside of its own plan, and those that
 * any other step, such as a fix, changed outside of every plan.
 */
function _listOutsidePaths(
  options: Readonly<Pick<BodyOptions, "build" | "draft" | "commitPaths">>,
): string[] {
  const { build, draft, commitPaths } = options;
  const plannedPaths = new Set(
    draft.plan.tasks.flatMap((task) => {
      return task.files;
    }),
  );
  const taskPaths = build.tasks.flatMap((task) => {
    return task.outsidePlan;
  });
  const unplannedPaths = build.steps.flatMap((step) => {
    return step.changes.flatMap(({ path }) => {
      return plannedPaths.has(path) ? [] : [path];
    });
  });
  return _keepCommitted({
    paths: [...taskPaths, ...unplannedPaths],
    commitPaths,
  });
}

/** Cuts a description at a line, and says so. */
function _cutBody(lines: readonly string[]): string {
  const body = `${lines.join("\n").trimEnd()}\n`;
  if (body.length <= MAX_BODY_LENGTH) {
    return body;
  }
  const ending = `\n\n${_CUT_NOTICE}\n`;
  const bodyStart = body.slice(0, MAX_BODY_LENGTH - ending.length);
  return `${bodyStart.slice(0, bodyStart.lastIndexOf("\n")).trimEnd()}${ending}`;
}

/** Formats the findings that the build did not solve. */
function _listOpenFindings(
  options: Readonly<{
    findings: readonly FindingRecord[];
    build: Readonly<BuildRecord>;
    quote: Quote;
  }>,
): string[] {
  const { findings, build, quote } = options;
  return findings.flatMap((finding) => {
    return finding.status === "open"
      ? _formatOpenFinding({ finding, build, quote })
      : [];
  });
}

/** Formats a finding that could not be shown, and nothing for any other. */
function _formatUnverifiedFinding(
  options: Readonly<{ finding: FindingRecord; quote: Quote }>,
): string[] {
  const { finding, quote } = options;
  const { status, reason } = finding;
  return status === "unverified"
    ? [
        _formatFindingTitle({ finding, quote }),
        ...(reason === undefined ? [] : [`  - Why: ${quote(reason)}`]),
      ]
    : [];
}

/**
 * Builds the description of a pull request from the records of its build.
 *
 * Everything that a model or a person wrote is quoted as code, without private
 * folders and IDs. The commands of declared checks and all output stay out.
 */
export function buildHandoffBody(options: Readonly<BodyOptions>): string {
  const { build, draft, draftReasons, redact } = options;
  const quote: Quote = (text) => {
    return quoteAsCode({ text: redact(text) });
  };
  const findings = build.rounds.flatMap((round) => {
    return round.findings;
  });
  return _cutBody([
    `Goal: ${quote(draft.spec.goal)}`,
    "",
    ..._createSection({
      title: "Open problems",
      lines: _listOpenFindings({ findings, build, quote }),
    }),
    ..._createSection({
      title: "Why this is a draft",
      lines: draftReasons.map((reason) => {
        return `- ${reason}`;
      }),
    }),
    ..._createSection({
      title: "Criteria",
      lines: _createCriteriaTable(options),
    }),
    ..._createSection({
      title: "Assumptions",
      lines: _listAssumptions({ draft, quote }),
    }),
    ..._createSection({
      title: "Findings that could not be shown",
      lines: findings.flatMap((finding) => {
        return _formatUnverifiedFinding({ finding, quote });
      }),
    }),
    ..._createSection({
      title: "Files edited by hand",
      lines: _listHandEdits({ ...options, quote }),
    }),
    ..._createSection({
      title: "Files outside the plan",
      lines: _listPaths({ paths: _listOutsidePaths(options), quote }),
    }),
  ]);
}
