import { chmod, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  MAX_STEP_BYTES,
  STEP_FILE_NAME,
  assertExpectedStep,
  parseBuildStep,
  readStepFile,
  writeStepFile,
} from "./stepFileHelpers.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
  createBuildStep,
  createNumberedChecks,
  seedBuildFolder,
  writeStepFixture,
} from "../__tests__/buildChildTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Creates a disposable project with an empty private build folder. */
async function _createStepFixture(): Promise<{
  scope: WorkspaceScope;
  buildFolder: string;
}> {
  const fixture = await createCheckpointTempFixture();
  const scope = await createWorkspace(fixture);
  return { scope, buildFolder: await seedBuildFolder(scope) };
}

describe("readStepFile", () => {
  it("reads the step that the parent wrote", async () => {
    const { scope, buildFolder } = await _createStepFixture();
    const step = createBuildStep({
      checks: createNumberedChecks(2),
      requiresFailing: "check-2",
    });
    await writeStepFixture({ buildFolder, step });

    expect(await readStepFile({ scope, buildId: BUILD_TEST_ID })).toEqual(step);
  });

  it.each([
    { name: "no step", text: undefined },
    { name: "a cut-off step", text: '{"version":1' },
    {
      name: "a repeated key",
      text: JSON.stringify(createBuildStep()).replace("{", '{"version":1,'),
    },
    {
      name: "a step over 64 KiB",
      text: JSON.stringify(createBuildStep()).padEnd(MAX_STEP_BYTES + 1),
    },
  ])("refuses $name", async ({ text }) => {
    const { scope, buildFolder } = await _createStepFixture();
    if (text !== undefined) {
      await writeStepFixture({ buildFolder, step: text });
    }

    await expect(
      readStepFile({ scope, buildId: BUILD_TEST_ID }),
    ).rejects.toThrow();
  });

  it("refuses a step that others can write or that is a link", async () => {
    const open = await _createStepFixture();
    await writeStepFixture({ ...open, step: createBuildStep() });
    await chmod(join(open.buildFolder, STEP_FILE_NAME), 0o666);
    const linked = await _createStepFixture();
    const target = join(linked.scope.cwd, "step.json");
    await writeFile(target, JSON.stringify(createBuildStep()), { mode: 0o600 });
    await symlink(target, join(linked.buildFolder, STEP_FILE_NAME));

    await expect(
      readStepFile({ scope: open.scope, buildId: BUILD_TEST_ID }),
    ).rejects.toThrow();
    await expect(
      readStepFile({ scope: linked.scope, buildId: BUILD_TEST_ID }),
    ).rejects.toThrow();
  });
});

describe("parseBuildStep", () => {
  it.each([0, 8, 9, 16])("accepts %i checks", (count) => {
    const step = createBuildStep({ checks: createNumberedChecks(count) });
    expect(parseBuildStep(step)).toEqual(step);
  });

  it.each([
    {
      name: "17 checks",
      step: createBuildStep({ checks: createNumberedChecks(17) }),
      reason: /1 to 16/,
    },
    {
      name: "a repeated check",
      step: createBuildStep({
        checks: [...createNumberedChecks(1), ...createNumberedChecks(1)],
      }),
      reason: /distinct/,
    },
    {
      name: "a digest of other checks",
      step: { ...createBuildStep(), checks: createNumberedChecks(1) },
      reason: /digest/,
    },
    {
      name: "an unknown check that must fail",
      step: createBuildStep({
        checks: createNumberedChecks(1),
        requiresFailing: "check-2",
      }),
      reason: /must fail first/,
    },
    {
      name: "a measurement with a check that must fail",
      step: createBuildStep({
        kind: "measurement",
        checks: createNumberedChecks(1),
        requiresFailing: "check-1",
      }),
      reason: /Only a model step/,
    },
    {
      name: "another version",
      step: { ...createBuildStep(), version: 2 },
      reason: /not valid/,
    },
    {
      name: "an extra field",
      step: { ...createBuildStep(), prompt: "Do it." },
      reason: /not valid/,
    },
  ])("refuses $name", ({ step, reason }) => {
    expect(() => {
      return parseBuildStep(step);
    }).toThrow(reason);
  });
});

describe("assertExpectedStep", () => {
  const launch = {
    buildId: BUILD_TEST_ID,
    nonce: BUILD_TEST_NONCE,
    expectedKind: "model" as const,
  };

  it.each([
    { stepNumber: 7, previousStepNumber: undefined },
    { stepNumber: 8, previousStepNumber: 7 },
  ])(
    "accepts step $stepNumber after $previousStepNumber",
    ({ stepNumber, previousStepNumber }) => {
      expect(() => {
        assertExpectedStep({
          ...launch,
          step: createBuildStep({ stepNumber }),
          previousStepNumber,
        });
      }).not.toThrow();
    },
  );

  it.each([6, 7, 9])("refuses step %i after step 7", (stepNumber) => {
    expect(() => {
      assertExpectedStep({
        ...launch,
        step: createBuildStep({ stepNumber }),
        previousStepNumber: 7,
      });
    }).toThrow("expected step 8");
  });

  it.each([
    { kind: "model", expectedKind: "measurement" },
    { kind: "measurement", expectedKind: "model" },
  ] as const)(
    "refuses a $kind step for a $expectedKind",
    ({ kind, expectedKind }) => {
      expect(() => {
        assertExpectedStep({
          ...launch,
          step: createBuildStep({ kind }),
          expectedKind,
          previousStepNumber: undefined,
        });
      }).toThrow(`is a ${kind} step`);
    },
  );
});

describe("writeStepFile", () => {
  it("replaces the step with one that the child can read", async () => {
    const { scope, buildFolder } = await _createStepFixture();
    const secondStep = createBuildStep({
      stepNumber: 2,
      checks: createNumberedChecks(1),
    });
    await writeStepFile({ scope, step: createBuildStep() });
    await writeStepFile({ scope, step: secondStep });

    expect(await readStepFile({ scope, buildId: BUILD_TEST_ID })).toEqual(
      secondStep,
    );
    const { mode } = await stat(join(buildFolder, STEP_FILE_NAME));
    expect(mode & 0o777).toBe(0o600);
  });

  it("does not write a step that the child would refuse", async () => {
    const { scope } = await _createStepFixture();
    const step = createBuildStep({ checks: createNumberedChecks(1) });
    await writeStepFile({ scope, step });

    await expect(
      writeStepFile({ scope, step: { ...step, checks: [] } }),
    ).rejects.toThrow(/digest/);
    expect(await readStepFile({ scope, buildId: BUILD_TEST_ID })).toEqual(step);
  });
});
