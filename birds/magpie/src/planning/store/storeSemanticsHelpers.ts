import type { z } from "zod";
import {
  makeDeclarationDigestFromChecks,
  parseChecks,
  type Selection,
} from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { Resolution } from "../applyAnswers/applyAnswers.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import type { Question } from "../records/records.types.ts";
import { assertQuestionsMatchDepth } from "../sharedHelpers/assertQuestionsMatchDepth.ts";
import { createFileIdentityFromDecimalIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import { createEligibleListingFromPaths } from "../workspace/workspaceHelpers.ts";
import type {
  PlanDeclarations,
  PlanProgressRecord,
  SavedPlan,
  StoredTreeBinding,
} from "./store.types.ts";
import { NEW_RUN_REMEDY } from "./store.constants.ts";
import { arePinnedFileRefsEqual } from "./storePrimitivesHelpers.ts";
import type { TREE_BINDING_SCHEMA } from "./storeSchemaHelpers.ts";

/** Converts pinned `PlanDeclarations` into an evidence `Selection`. */
export function declarationsToSelection(
  declarations: Readonly<PlanDeclarations>,
): Selection {
  const expectedDigest = makeDeclarationDigestFromChecks(declarations.checks);
  if (declarations.checks.length === 0) {
    if (declarations.declarationDigest !== expectedDigest) {
      throw new Error(
        "Empty check declarations digest does not match empty list.",
      );
    }
    return Object.freeze({ kind: "omitted" as const });
  }
  const parsed = parseChecks(JSON.stringify(declarations.checks));
  if (
    parsed.kind !== "declared" ||
    parsed.declarationDigest !== declarations.declarationDigest ||
    expectedDigest !== declarations.declarationDigest
  ) {
    throw new Error("Pinned planning check declarations failed validation.");
  }
  return parsed;
}

/** Verifies `paths` are strictly sorted by UTF-16 code units with no dupes. */
function _assertSortedUniquePaths(
  options: Readonly<{ paths: readonly string[]; label: string }>,
): void {
  options.paths.forEach((current, index) => {
    const previous = index === 0 ? undefined : options.paths[index - 1];
    if (previous !== undefined && !(previous < current)) {
      throw new Error(
        `${options.label} must be strictly sorted without duplicates.`,
      );
    }
  });
}

/** Verifies `TreeBinding` invariants including scope mode and path listing. */
function _assertValidTreeBinding(
  tree: Readonly<z.infer<typeof TREE_BINDING_SCHEMA>>,
): void {
  if (
    (tree.sourceMode === "git" && tree.git === undefined) ||
    (tree.sourceMode === "plain" && tree.git !== undefined)
  ) {
    throw new Error("Persisted tree binding sourceMode contradicts Git state.");
  }
  _assertSortedUniquePaths({
    paths: tree.initialPaths,
    label: "Tree initialPaths",
  });
  _assertSortedUniquePaths({
    paths: tree.presentPaths,
    label: "Tree presentPaths",
  });
  const initialSet = new Set(tree.initialPaths);
  const allPresentRetained = tree.presentPaths.every((relativePath) => {
    return initialSet.has(relativePath);
  });
  if (!allPresentRetained) {
    throw new Error("Tree presentPaths must be a subset of initialPaths.");
  }
  const expectedListing = createEligibleListingFromPaths({
    paths: tree.presentPaths,
  });
  if (JSON.stringify(tree.pathListing) !== JSON.stringify(expectedListing)) {
    throw new Error("Tree pathListing does not match presentPaths.");
  }
}

/** Verifies ordered resolutions match questions and assumption provenance. */
function _assertResolutionsMatchQuestions(
  options: Readonly<{
    questions: readonly Question[];
    resolutions: readonly Resolution[];
  }>,
): void {
  const indexById = new Map<string, number>();
  const questionById = new Map<string, Question>();
  options.questions.forEach((question, index) => {
    indexById.set(question.id, index);
    questionById.set(question.id, question);
  });
  let lastIndex = -1;
  options.resolutions.forEach((resolution) => {
    const questionIndex = indexById.get(resolution.questionId);
    const question = questionById.get(resolution.questionId);
    if (questionIndex === undefined || question === undefined) {
      throw new Error("Resolution references an unknown planning question.");
    }
    if (questionIndex <= lastIndex) {
      throw new Error("Resolutions must follow question order without dupes.");
    }
    lastIndex = questionIndex;
    const validOption = question.options.some((option) => {
      return option.id === resolution.optionId;
    });
    if (!validOption) {
      throw new Error("Resolution option does not exist on question.");
    }
    if (
      resolution.source !== "explicit" &&
      (resolution.optionId !== question.recommendedOptionId ||
        resolution.reason !== question.recommendationReason ||
        resolution.changeCondition !== question.changeCondition)
    ) {
      throw new Error("Assumed resolution does not match recommendation.");
    }
  });
}

/** Verifies optional baseline check rows match declared checks in order. */
function _assertBaselineMatchesDeclarations(
  options: Readonly<{
    baseline: Readonly<Baseline> | undefined;
    declarations: Readonly<PlanDeclarations>;
  }>,
): void {
  if (options.baseline === undefined) {
    return;
  }
  if (options.declarations.checks.length === 0) {
    throw new Error("Pinned baseline requires declared checks.");
  }
  const rowIds = options.baseline.rows.map((row) => {
    return row.id;
  });
  const checkIds = options.declarations.checks.map((check) => {
    return check.id;
  });
  if (JSON.stringify(rowIds) !== JSON.stringify(checkIds)) {
    throw new Error("Pinned baseline rows do not match declared check IDs.");
  }
}

/** Runs all cross-field semantic checks on a parsed `PlanProgressRecord`. */
export function assertProgressSemantics(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    expectedRunId: string;
  }>,
): void {
  const { progress, expectedRunId } = options;
  if (
    progress.runId !== expectedRunId ||
    progress.tree.runId !== expectedRunId
  ) {
    throw new Error("Planning progress runId does not match run directory.");
  }
  _assertValidTreeBinding(progress.tree);
  declarationsToSelection(progress.declarations);
  if (
    progress.declarations.declarationDigest !== progress.tree.declarationDigest
  ) {
    throw new Error(
      "Planning progress declarations digest does not match tree binding.",
    );
  }
  _assertBaselineMatchesDeclarations({
    baseline: progress.baseline,
    declarations: progress.declarations,
  });
  assertQuestionsMatchDepth({
    questions: progress.questions,
    depth: progress.inputs.depth,
  });
  _assertResolutionsMatchQuestions({
    questions: progress.questions,
    resolutions: progress.resolutions,
  });
  if (
    progress.draftPin !== undefined &&
    progress.resolutions.length !== progress.questions.length
  ) {
    throw new Error(
      "Progress cannot pin a draft while planning questions remain unresolved.",
    );
  }
}

/** Verifies `scope` matches the run's persisted canonical cwd and inode. */
export function assertScopeMatchesPlanCwd(
  options: Readonly<{
    scope: WorkspaceScope;
    tree: Readonly<StoredTreeBinding>;
  }>,
): void {
  const { scope, tree } = options;
  if (
    scope.cwd !== tree.cwd ||
    !areIdentitiesEqual({
      left: scope.cwdIdentity,
      right: createFileIdentityFromDecimalIdentity(tree.cwdIdentity),
    })
  ) {
    throw new Error(
      `Crossed workspace cwd: planning run belongs to another directory. ${NEW_RUN_REMEDY}`,
    );
  }
}

/**
 * Confirms that a freshly reread `SavedPlan` still matches `expected`'s
 * directory identities, file identities, and raw-byte SHA-256 hashes.
 */
export function assertMatchesExpectedPlan(
  options: Readonly<{
    current: Readonly<SavedPlan>;
    expected: Readonly<SavedPlan>;
  }>,
): void {
  const { current, expected } = options;
  const directoriesMatch =
    current.directories.plansDirectoryIdentity.dev ===
      expected.directories.plansDirectoryIdentity.dev &&
    current.directories.plansDirectoryIdentity.ino ===
      expected.directories.plansDirectoryIdentity.ino &&
    current.directories.runDirectoryIdentity.dev ===
      expected.directories.runDirectoryIdentity.dev &&
    current.directories.runDirectoryIdentity.ino ===
      expected.directories.runDirectoryIdentity.ino;
  const filesMatch =
    arePinnedFileRefsEqual({
      left: current.files.progress,
      right: expected.files.progress,
    }) &&
    arePinnedFileRefsEqual({
      left: current.files.draft,
      right: expected.files.draft,
    }) &&
    arePinnedFileRefsEqual({
      left: current.files.decision,
      right: expected.files.decision,
    });
  if (
    current.runId !== expected.runId ||
    current.state !== expected.state ||
    !directoriesMatch ||
    !filesMatch
  ) {
    throw new Error(
      `Stale planning state: on-disk records changed since last read. ${NEW_RUN_REMEDY}`,
    );
  }
}
