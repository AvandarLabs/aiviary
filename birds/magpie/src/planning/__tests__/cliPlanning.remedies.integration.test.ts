import { lstat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createTrackedFixture,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { SavedPlan } from "../store/store.types.ts";
import {
  createInitialProgress,
  createPendingPlan,
} from "../store/__tests__/storeTestHelpers.ts";
import { saveProgress } from "../store/storeHelpers.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  buildDraftJson,
  cliPlanningFixtures,
  seedDatesProject,
} from "./cliPlanningTestHelpers.ts";

afterEach(async () => {
  await closeTrackedFixtures(cliPlanningFixtures);
});

async function _createSavedFixture(
  isPending = false,
): Promise<{ fixture: CliFixture; saved: SavedPlan }> {
  const fixture = await createTrackedFixture({ tracked: cliPlanningFixtures });
  await seedDatesProject(fixture.project);
  const scope = await createPlanningScope({
    cwd: fixture.project,
    home: fixture.birdHome,
    create: true,
  });
  const saved = isPending
    ? await createPendingPlan({ scope })
    : await saveProgress({
        scope,
        progress: await createInitialProgress({ scope }),
      });
  return { fixture, saved };
}

describe("planning CLI recovery remedies", () => {
  it("waits on a held lock without abandoning the run and restores status after unlock", async () => {
    const { fixture, saved } = await _createSavedFixture();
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

  it("gives unanswered bare resume an answers command that can advance the run", async () => {
    const { fixture, saved } = await _createSavedFixture();
    const bare = await fixture.runCli({
      args: ["--magpie-plan", "--resume", saved.runId],
      ollamaUnavailable: true,
    });
    expect(bare.timedOut).toBe(false);
    expect(bare.code).toBe(1);
    expect(bare.stdout).toBe("");
    expect(bare.requests).toHaveLength(0);
    expect(bare.stderr).toContain(
      `Answer them with: magpie --magpie-plan --resume ${saved.runId} --answers '{"Q1":`,
    );
    expect(bare.stderr).not.toContain("Resume saved progress with:");
    const answers = /Answer them with:.*--answers '([^']+)'/.exec(
      bare.stderr,
    )?.[1];
    expect(answers).toBeDefined();
    const continued = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        saved.runId,
        "--answers",
        answers ?? "",
      ],
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep(
            buildDraftJson({
              goal: saved.progress.inputs.goal,
              useDatesCheck: true,
            }),
          ),
        ]),
      },
    });
    expect(continued.timedOut).toBe(false);
    expect(continued.code, continued.stderr).toBe(0);
    expect(JSON.parse(continued.stdout)).toMatchObject({
      state: "pending",
      runId: saved.runId,
    });
  }, 30_000);

  it("directs a pending bare resume through review before digest-bound approval", async () => {
    const { fixture, saved } = await _createSavedFixture(true);
    const args = ["--magpie-plan", "--resume", saved.runId];
    const bare = await fixture.runCli({ args, ollamaUnavailable: true });
    expect(bare.timedOut).toBe(false);
    expect(bare.code).toBe(1);
    expect(bare.stdout).toBe("");
    expect(bare.requests).toHaveLength(0);
    expect(bare.stderr).toContain(
      `Review it with --status, then run: magpie --magpie-plan --resume ${saved.runId} --approve ${saved.draftSha256}`,
    );
    expect(bare.stderr).not.toContain("Resume saved progress with:");
    const reviewed = await fixture.runCli({
      args: [...args, "--status"],
      ollamaUnavailable: true,
    });
    expect(reviewed.code, reviewed.stderr).toBe(0);
    expect(JSON.parse(reviewed.stdout)).toMatchObject({
      state: "pending",
      draftSha256: saved.draftSha256,
    });
    const approved = await fixture.runCli({
      args: [...args, "--approve", saved.draftSha256 ?? ""],
      ollamaUnavailable: true,
    });
    expect(approved.code, approved.stderr).toBe(0);
    expect(JSON.parse(approved.stdout)).toMatchObject({
      state: "approved",
      receipt: { draftSha256: saved.draftSha256 },
    });
  }, 30_000);
});
