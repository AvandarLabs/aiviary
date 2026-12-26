import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeDeclarationDigestFromChecks } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createRecordDirectory } from "../../../privateRecords/recordDirectoryHelpers.ts";
import { createEffectiveRecordIo } from "../../../privateRecords/recordPrimitivesHelpers.ts";
import { createBuildRef } from "../../store/storeHelpers/storeHelpers.ts";
import type { BuildStep } from "../buildChild.types.ts";
import { STEP_FILE_NAME } from "../stepFileHelpers/stepFileHelpers.ts";

/** Build ID used by every build child fixture. */
export const BUILD_TEST_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

/** Launch nonce paired with `BUILD_TEST_ID`. */
export const BUILD_TEST_NONCE = "fedcba9876543210fedcba9876543210";

/** Builds a valid step, with a digest that matches its checks. */
export function createBuildStep(
  overrides: Readonly<Partial<BuildStep>> = {},
): BuildStep {
  const checks = overrides.checks ?? [];
  return {
    version: 1,
    buildId: BUILD_TEST_ID,
    nonce: BUILD_TEST_NONCE,
    stepNumber: 1,
    kind: "model",
    checks,
    declarationDigest: makeDeclarationDigestFromChecks(checks),
    ...overrides,
  };
}

/** Builds `count` distinct checks. */
export function createNumberedChecks(count: number): BuildStep["checks"] {
  return Array.from({ length: count }, (_unused, index) => {
    return { id: `check-${index + 1}`, command: `pnpm test part-${index + 1}` };
  });
}

/** Creates the private folder of the test build and returns its path. */
export async function seedBuildFolder(scope: WorkspaceScope): Promise<string> {
  const directories = await createRecordDirectory({
    ref: createBuildRef({ scope, buildId: BUILD_TEST_ID }),
    io: createEffectiveRecordIo(),
  });
  return directories.recordDirectory;
}

/** Writes `step.json` into a build folder, as text or as a step. */
export async function writeStepFixture(
  options: Readonly<{ buildFolder: string; step: BuildStep | string }>,
): Promise<void> {
  const { buildFolder, step } = options;
  await writeFile(
    join(buildFolder, STEP_FILE_NAME),
    typeof step === "string" ? step : `${JSON.stringify(step)}\n`,
    { mode: 0o600 },
  );
}
