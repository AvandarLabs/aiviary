import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import type { Offer } from "../records/delivery.types.ts";
import type { Handoff, SavedHandoff } from "./handoff.types.ts";
import { textToVisibleLine } from "./quoteTextHelpers/quoteTextHelpers.ts";

/** Formats a titled list of names, or nothing for an empty one. */
function _formatList(
  options: Readonly<{ title: string; names: readonly string[] }>,
): string[] {
  const { title, names } = options;
  return names.length === 0
    ? []
    : [
        `  ${title}`,
        ...names.map((name) => {
          return `    ${escapeForDisplay(name)}`;
        }),
      ];
}

/** Lists the files that are committed, and those that need a closer look. */
function _formatHandoffFiles(handoff: Readonly<Handoff>): string[] {
  const { files, mixedPaths, leftOutPaths } = handoff;
  const committedPaths = new Set(
    files.map((file) => {
      return file.path;
    }),
  );
  return [
    ..._formatList({
      title: "Files:",
      names: files.map(({ change, path }) => {
        return `${change} ${path}`;
      }),
    }),
    ..._formatList({
      title:
        "Files with uncommitted edits from before the build, which it changed:",
      names: mixedPaths.map((path) => {
        return committedPaths.has(path)
          ? path
          : `${path} (undone or deleted, so not in this pull request)`;
      }),
    }),
    ..._formatList({
      title: "Uncommitted files that stay out:",
      names: leftOutPaths,
    }),
  ];
}

/**
 * Formats everything that a person confirms with the digest.
 *
 * No list is shortened, because whatever is missing here would be confirmed
 * unseen.
 */
function _formatHandoff(savedHandoff: Readonly<SavedHandoff>): string[] {
  const { handoff, sha256 } = savedHandoff;
  const { title, body, isDraft, draftReasons } = handoff;
  const { repository, remote, pushAddress, base, branch } = handoff;
  return [
    isDraft ? "Draft pull request to confirm:" : "Pull request to confirm:",
    `  Title: ${escapeForDisplay(title)}`,
    `  Into: ${escapeForDisplay(`${base} of ${repository} (remote ${remote})`)}`,
    ...(pushAddress === undefined
      ? []
      : [`  Pushed to: ${escapeForDisplay(pushAddress)}`]),
    `  New branch: ${escapeForDisplay(branch)}`,
    ..._formatList({ title: "A draft, because:", names: draftReasons }),
    ..._formatList({
      title: "Commits that are not in the base yet and come along:",
      names: handoff.aheadSubjects,
    }),
    ..._formatHandoffFiles(handoff),
    "  Description:",
    ...body
      .trimEnd()
      .split("\n")
      .map((line) => {
        return `    ${textToVisibleLine(line)}`.trimEnd();
      }),
    `  Digest: ${sha256}`,
  ];
}

/** Formats what can be offered for a finished build, or why nothing can. */
export function formatOffer(
  options: Readonly<{ offer: Offer; savedHandoff?: SavedHandoff }>,
): string[] {
  const { offer, savedHandoff } = options;
  if (offer.kind === "none") {
    return [
      "No pull request can be offered:",
      ...offer.reasons.flatMap(({ reason, fix }) => {
        return [
          `  ${escapeForDisplay(reason)}`,
          `    Fix: ${escapeForDisplay(fix)}`,
        ];
      }),
    ];
  }
  return savedHandoff === undefined ? [] : _formatHandoff(savedHandoff);
}
