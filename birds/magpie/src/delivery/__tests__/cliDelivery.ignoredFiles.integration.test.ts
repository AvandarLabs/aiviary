import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  EMPTY_REVIEW,
  createWriteTurns,
  findResumeId,
  readDeliveryFailure,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  createHandoffProject,
  type HandoffProject,
} from "./cliHandoffTestHelpers.ts";

const _fixtures: CliFixture[] = [];

const _REPORT_PATH = "reports/junit.xml";

/** Test that writes another report on every run, once the bug is fixed. */
const _REPORTING_TEST_SOURCE = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const isFixed = readFileSync("src/date.ts", "utf8").includes("fixed");
if (isFixed) {
  mkdirSync("reports", { recursive: true });
  writeFileSync("${_REPORT_PATH}", \`\${process.hrtime.bigint()}\\n\`);
}
process.exit(isFixed ? 0 : 1);
`;

const _WRITE_FIX = createWriteTurns({
  path: "src/date.ts",
  content: "fixed\n",
});

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Runs a build that stops because the check of T1 writes a report. */
async function _stopAtReport(harness: HandoffProject): Promise<string> {
  const run = await harness.run({
    args: [harness.project.plan.runId, "--non-interactive"],
    chatSteps: _WRITE_FIX,
  });
  const stderr = readDeliveryFailure(run);
  expect(stderr).toMatch(/stopped at T1/);
  return findResumeId(stderr);
}

describe("a report that Git ignores only after the build stopped", () => {
  it.each([
    ["stays", false],
    ["is deleted too", true],
  ])(
    "no longer blocks the build if it %s",
    async (_name, isDeleted) => {
      const harness = await createHandoffProject({
        tracked: _fixtures,
        files: { "test/date.test.mjs": _REPORTING_TEST_SOURCE },
      });
      const { project: folder } = harness.project.fixture;
      const buildId = await _stopAtReport(harness);
      const firstReport = await readFile(join(folder, _REPORT_PATH), "utf8");

      await writeFile(join(folder, ".gitignore"), "reports/\n");
      if (isDeleted) {
        await rm(join(folder, "reports"), { recursive: true });
      }
      const resumed = await harness.run({
        args: ["--resume", buildId, "--accept-changes", "--non-interactive"],
        chatSteps: [..._WRITE_FIX, ...EMPTY_REVIEW],
      });

      const { state, handoff } = readDeliveryResult(resumed);
      expect(state).toBe("ready");
      expect(handoff?.files).toMatchObject([
        { path: ".gitignore" },
        { path: "src/date.ts" },
      ]);
      // The build made this file, so a person hears that it stays behind.
      expect(handoff?.leftOutPaths).toEqual([_REPORT_PATH]);
      expect(await readFile(join(folder, _REPORT_PATH), "utf8")).not.toBe(
        firstReport,
      );
    },
    180_000,
  );
});
