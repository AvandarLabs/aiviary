import { readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createTrackedFixture,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { cleanupCheckpointTestFixtures } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { runZeroWriteSafetyScenario } from "./cliPlanningSafetyAssertHelpers.ts";
import {
  assertInvalidCitationRejected,
  assertWatchedDriftOutcome,
} from "./cliPlanningSafetyFlowHelpers.ts";
import { seedSafetyWorkspace } from "./cliPlanningSafetySeedHelpers.ts";
import { DEFAULT_GOAL, safetyFixtures } from "./cliPlanningSafetyFixtures.ts";
import {
  sleep,
  snapshotWorkspace,
  startVerifiedFixtureWatcher,
} from "./cliPlanningSafetyWatchHelpers/cliPlanningSafetyWatchHelpers.ts";
import { createMinimalStandardChatHandler } from "./cliPlanningSafetyWireHelpers.ts";

afterEach(async () => {
  await Promise.all([
    closeTrackedFixtures(safetyFixtures),
    cleanupCheckpointTestFixtures(),
  ]);
});

describe("magpie --magpie-plan zero-write safety, baseline, and wire parity", () => {
  it.each([
    { label: "Git pipe", isGit: true, usePty: false },
    { label: "Git PTY", isGit: true, usePty: true },
    { label: "plain pipe", isGit: false, usePty: false },
    { label: "plain PTY", isGit: false, usePty: true },
  ])(
    "enforces read-only safety with zero writes, watcher events, checks, monitors, or secret leaks in $label runs",
    async ({ isGit, usePty }) => {
      await runZeroWriteSafetyScenario({ isGit, usePty });
    },
    90_000,
  );

  it("allows only the deliberate harness edit in a watched PTY drift refusal", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await seedSafetyWorkspace({ fixture, isGit: true });
    const datePath = join(fixture.project, "src", "date.ts");
    const driftContent = "return 'drift-test'\n";
    await sleep(250);
    const beforeSnapshot = await snapshotWorkspace({
      projectDir: fixture.project,
      isGit: true,
    });
    const watcher = await startVerifiedFixtureWatcher(fixture.project);
    try {
      const drifted = await fixture.runCli({
        args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
        timeoutMs: 45_000,
        pty: {
          steps: [
            {
              waitFor: "Approve this spec and plan",
              writeFile: { path: datePath, content: driftContent },
              send: "\x1b[B\r",
            },
          ],
        },
        handlers: { chat: createMinimalStandardChatHandler() },
      });
      await sleep(100);
      await assertWatchedDriftOutcome({
        projectDir: fixture.project,
        datePath,
        driftContent,
        drifted,
        events: watcher.getEvents(),
        beforeSnapshot,
      });
    } finally {
      watcher.close();
    }
  }, 60_000);

  it("rejects out-of-range paged and fabricated citations without writing to workspace or plans", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await seedSafetyWorkspace({ fixture, isGit: false });
    const beforeSnapshot = await snapshotWorkspace({
      projectDir: fixture.project,
      isGit: false,
    });
    await assertInvalidCitationRejected({
      fixture,
      call: makeReadToolCallFromOptions({
        id: "call_paged_only",
        path: "src/paged.ts",
        offset: 11,
        limit: 2,
      }),
      finding: {
        observation: "Line 13 was outside the paged read window.",
        path: "src/paged.ts",
        line: 13,
        excerpt: "paged-line-13",
      },
    });
    await assertInvalidCitationRejected({
      fixture,
      call: makeReadToolCallFromOptions({
        id: "call_date_only",
        path: "src/date.ts",
      }),
      finding: {
        observation: "Fabricated excerpt on read line.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return 'fabricated'",
      },
    });
    expect(
      await snapshotWorkspace({ projectDir: fixture.project, isGit: false }),
    ).toEqual(beforeSnapshot);
    const planEntries = await readdir(join(fixture.birdHome, "plans")).catch(
      () => {
        return [];
      },
    );
    expect(planEntries).toEqual([]);
  }, 45_000);

  it("makes zero chat requests on extension load failure or unsafe MAGPIE_HOME", async () => {
    const fixture = await createTrackedFixture({ tracked: safetyFixtures });
    await seedSafetyWorkspace({ fixture, isGit: true });

    const markerPath = join(fixture.root, "fail-magpie-extension.marker");
    await writeFile(markerPath, "FAIL\n", "utf8");
    const extensionFailure = await fixture.runCli({
      args: ["--magpie-plan", "--goal", DEFAULT_GOAL],
      failMagpieReloadMarkerPath: markerPath,
    });
    expect(extensionFailure.timedOut).toBe(false);
    expect(extensionFailure.code).not.toBe(0);
    expect(extensionFailure.stdout).toBe("");
    expect(extensionFailure.chatRequests).toHaveLength(0);

    const unsafeHomes = [
      join(fixture.project, "nested-magpie-home"),
      join(fixture.project, ".git", "magpie-home"),
    ];
    await unsafeHomes.reduce<Promise<void>>(async (chain, unsafeHome) => {
      await chain;
      const refused = await fixture.runCli({
        args: ["--magpie-plan", "--goal", DEFAULT_GOAL],
        env: { MAGPIE_HOME: unsafeHome },
      });
      expect(refused.timedOut).toBe(false);
      expect(refused.code).not.toBe(0);
      expect(refused.stdout).toBe("");
      expect(refused.requests).toHaveLength(0);
      expect(refused.chatRequests).toHaveLength(0);
      await expect(stat(unsafeHome)).rejects.toMatchObject({ code: "ENOENT" });
    }, Promise.resolve());
  }, 45_000);
});
