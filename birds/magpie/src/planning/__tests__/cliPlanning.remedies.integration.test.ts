import { lstat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createTrackedFixture,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { createInitialProgress } from "../store/__tests__/storeTestHelpers.ts";
import { saveProgress } from "../store/storeHelpers.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  cliPlanningFixtures,
  seedDatesProject,
} from "./cliPlanningTestHelpers.ts";

afterEach(async () => {
  await closeTrackedFixtures(cliPlanningFixtures);
});

describe("planning CLI recovery remedies", () => {
  it("waits on a held lock without abandoning the run and restores status after unlock", async () => {
    const fixture = await createTrackedFixture({
      tracked: cliPlanningFixtures,
    });
    await seedDatesProject(fixture.project);
    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: true,
    });
    const progress = await createInitialProgress({ scope });
    const saved = await saveProgress({ scope, progress });
    const lockPath = join(fixture.birdHome, "plans", saved.runId, ".lock");
    await writeFile(lockPath, "", { mode: 0o600 });
    const originalLock = await lstat(lockPath, { bigint: true });
    const invocation = {
      args: ["--magpie-plan", "--resume", saved.runId, "--status"],
      ollamaUnavailable: true,
    };

    const locked = await fixture.runCli(invocation);
    expect(locked.timedOut).toBe(false);
    expect(locked.code).toBe(1);
    expect(locked.stdout).toBe("");
    expect(locked.stderr).toContain(
      "Wait for the other planning command to finish",
    );
    expect(locked.stderr).toContain("retry");
    expect(locked.stderr).toContain("only if no writer is alive");
    expect((await lstat(lockPath, { bigint: true })).ino).toBe(
      originalLock.ino,
    );
    await unlink(lockPath);

    const unlocked = await fixture.runCli(invocation);
    expect(unlocked.timedOut).toBe(false);
    expect(unlocked.code, unlocked.stderr).toBe(0);
    expect(JSON.parse(unlocked.stdout)).toMatchObject({
      runId: saved.runId,
      state: "questions",
    });
    expect(unlocked.requests).toHaveLength(0);
  }, 30_000);
});
