import { z } from "zod";
import {
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
  makeDeclarationDigestFromChecks,
} from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { decodeStrictJsonObject } from "../../../planning/sharedHelpers/jsonObjectHelpers.ts";
import { SHA256_HEX_SCHEMA } from "../../../planning/store/storeSchemaHelpers.ts";
import { RECORD_ID_PATTERN } from "../../../privateRecords/privateRecords.constants.ts";
import type { RecordIo } from "../../../privateRecords/privateRecords.types.ts";
import { withRecordLock } from "../../../privateRecords/recordLockHelpers.ts";
import { createEffectiveRecordIo } from "../../../privateRecords/recordPrimitivesHelpers.ts";
import { replaceRecordFile } from "../../../privateRecords/recordPublishHelpers.ts";
import { readRecordFile } from "../../../privateRecords/recordReadHelpers.ts";
import type { StepKind } from "../../records/delivery.types.ts";
import { STEP_KIND_SCHEMA } from "../../records/deliverySchemas.ts";
import { createBuildRef } from "../../store/storeHelpers/storeHelpers.ts";
import type { BuildStep } from "../buildChild.types.ts";
import { BUILD_NONCE_PATTERN } from "../buildChildArgvHelpers/buildChildArgvHelpers.ts";

/** Name of the file that holds the current step inside a build's folder. */
export const STEP_FILE_NAME = "step.json";

/** Largest `step.json` that is written or read (64 KiB). */
export const MAX_STEP_BYTES = 64 * 1024;

/** Finds what is wrong with a step's checks, or returns `undefined`. */
function _findStepCheckProblem(step: Readonly<BuildStep>): string | undefined {
  const { kind, checks, declarationDigest, requiresFailing } = step;
  const selection =
    checks.length === 0
      ? undefined
      : createSelectionFromChecks({ checks, maxChecks: MAX_LEDGER_CHECKS });
  if (selection?.kind === "invalid") {
    return selection.reason;
  }
  if (makeDeclarationDigestFromChecks(checks) !== declarationDigest) {
    return "Its digest does not match its checks.";
  }
  if (kind === "measurement" && requiresFailing !== undefined) {
    return "Only a model step can name a check that must fail first.";
  }
  const isRequiredCheckKnown =
    requiresFailing === undefined ||
    checks.some((check) => {
      return check.id === requiresFailing;
    });
  return isRequiredCheckKnown
    ? undefined
    : "The check that must fail first is not one of its checks.";
}

const _BUILD_STEP_SCHEMA = z
  .strictObject({
    version: z.literal(1),
    buildId: z.string().regex(RECORD_ID_PATTERN),
    nonce: z.string().regex(BUILD_NONCE_PATTERN),
    stepNumber: z.int().positive(),
    kind: STEP_KIND_SCHEMA,
    checks: z.array(z.strictObject({ id: z.string(), command: z.string() })),
    declarationDigest: SHA256_HEX_SCHEMA,
    requiresFailing: z.string().optional(),
  })
  .superRefine((step, context) => {
    const problem = _findStepCheckProblem(step);
    if (problem !== undefined) {
      context.addIssue({ code: "custom", message: problem });
    }
  });

/** Validates the shape, checks, and digest of a step. */
export function parseBuildStep(rawStep: unknown): BuildStep {
  const parsed = _BUILD_STEP_SCHEMA.safeParse(rawStep);
  if (!parsed.success) {
    const problem = parsed.error.issues[0]?.message ?? "Unknown problem.";
    throw new Error(`The build step is not valid. ${problem}`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

type AssertExpectedStepOptions = {
  step: BuildStep;
  buildId: string;
  nonce: string;
  expectedKind: StepKind;
  previousStepNumber: number | undefined;
};

/**
 * Refuses a step that belongs to another build or child, that is not the one
 * after `previousStepNumber`, or that is not of the kind that was asked for.
 *
 * A child may start in the middle of a build, so its first step sets the
 * number.
 */
export function assertExpectedStep(
  options: Readonly<AssertExpectedStepOptions>,
): void {
  const { step, buildId, nonce, expectedKind, previousStepNumber } = options;
  if (step.buildId !== buildId) {
    throw new Error("The build step belongs to another build.");
  }
  if (step.nonce !== nonce) {
    throw new Error("The build step belongs to another launch of this build.");
  }
  if (
    previousStepNumber !== undefined &&
    step.stepNumber !== previousStepNumber + 1
  ) {
    throw new Error(
      `The build step is number ${step.stepNumber}, but Magpie expected step ${previousStepNumber + 1}.`,
    );
  }
  if (step.kind !== expectedKind) {
    throw new Error(
      `The build step is a ${step.kind} step, but Magpie was asked for a ${expectedKind} step.`,
    );
  }
}

/**
 * Replaces the current step of a build.
 *
 * Called by the parent before each prompt. It refuses a step that the child
 * would refuse, so that nothing is sent for it.
 */
export async function writeStepFile(
  options: Readonly<{
    scope: WorkspaceScope;
    step: BuildStep;
    io?: Readonly<RecordIo>;
  }>,
): Promise<void> {
  const step = parseBuildStep(options.step);
  const io = createEffectiveRecordIo(options.io);
  const ref = createBuildRef({ scope: options.scope, buildId: step.buildId });
  await withRecordLock({
    ref,
    io,
    run: (lock) => {
      return replaceRecordFile({
        ref,
        lock,
        fileName: STEP_FILE_NAME,
        payload: Buffer.from(`${JSON.stringify(step)}\n`, "utf8"),
        io,
      });
    },
  });
}

/** Reads the current step of a build from its private folder. */
export async function readStepFile(
  options: Readonly<{
    scope: WorkspaceScope;
    buildId: string;
    io?: Readonly<RecordIo>;
  }>,
): Promise<BuildStep> {
  const { scope, buildId } = options;
  const fileRead = await readRecordFile({
    ref: createBuildRef({ scope, buildId }),
    fileName: STEP_FILE_NAME,
    maxBytes: MAX_STEP_BYTES,
    io: createEffectiveRecordIo(options.io),
  });
  return parseBuildStep(
    decodeStrictJsonObject({
      rawBytes: fileRead.bytes,
      label: `step of build ${buildId}`,
      maxBytes: MAX_STEP_BYTES,
    }),
  );
}
