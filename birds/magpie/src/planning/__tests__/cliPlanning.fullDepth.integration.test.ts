import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  DATES_CHECK_JSON,
  buildDraftJson,
  buildFullExplorationJson,
  cliPlanningFixtures,
  seedDatesProject,
  sha256File,
  type ApprovedCliPayload,
  type DraftCliPayload,
  type ExploreCliPayload,
} from "./cliPlanningTestHelpers.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTrackedFixtures(cliPlanningFixtures);
});

describe("magpie --magpie-plan full-depth CLI workflow integration", () => {
  it("runs piped full depth, preserves recommended B across dismissal and resume, drafts, and enforces offline approval and double-decision rules", async () => {
    const fixture = await createTrackedFixture({
      tracked: cliPlanningFixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_explore_date",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(buildFullExplorationJson()),
        ]),
      },
    });
    await seedDatesProject(fixture.project);

    const exploreCli = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        "Reject impossible dates",
        "--magpie-checks",
        DATES_CHECK_JSON,
      ],
    });
    expect(exploreCli.timedOut).toBe(false);
    expect(exploreCli.code, exploreCli.stderr).toBe(0);
    const explorePayload = JSON.parse(exploreCli.stdout) as ExploreCliPayload;
    expect(explorePayload.version).toBe(1);
    expect(explorePayload.state).toBe("questions");
    expect(explorePayload.draftSha256).toBeUndefined();
    expect(explorePayload.receipt).toBeUndefined();
    expect(explorePayload.review.depth).toBe("full");
    expect(explorePayload.review.goal).toBe("Reject impossible dates");
    expect(
      explorePayload.questions.map((question) => {
        return question.id;
      }),
    ).toEqual(["Q1", "Q2"]);
    expect(explorePayload.nextCommand).toContain(
      `--resume ${explorePayload.runId}`,
    );

    // Ensure raw check command bytes were never sent to the model.
    const sentBodies = exploreCli.chatRequests
      .map((request) => {
        return request.rawBody;
      })
      .join("\n");
    expect(sentBodies).toContain("dates");
    expect(sentBodies).not.toContain("pnpm test dates");

    // Partial answer dismissing recommended B must keep ID B offline.
    const partialCli = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        explorePayload.runId,
        "--answers",
        '{"Q1":"dismiss"}',
      ],
      ollamaUnavailable: true,
    });
    expect(partialCli.timedOut).toBe(false);
    expect(partialCli.code, partialCli.stderr).toBe(0);
    expect(partialCli.requests).toHaveLength(0);
    expect(
      partialCli.spawns.filter((record) => {
        return record.command !== "git";
      }),
    ).toHaveLength(0);
    const partialPayload = JSON.parse(partialCli.stdout) as {
      state: string;
      questions: Array<{ id: string }>;
      review: {
        assumptions: Array<{
          questionId: string;
          optionId: string;
          source: string;
        }>;
        selectedApproach?: { optionId: string; source: string };
      };
    };
    expect(partialPayload.state).toBe("questions");
    expect(
      partialPayload.questions.map((question) => {
        return question.id;
      }),
    ).toEqual(["Q2"]);
    expect(partialPayload.review.assumptions).toMatchObject([
      { questionId: "Q1", optionId: "B", source: "dismissed" },
    ]);
    expect(partialPayload.review.selectedApproach).toMatchObject({
      optionId: "B",
      source: "dismissed",
    });

    // Reject approval combined with answering before touching disk or model.
    const earlyApprove = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        explorePayload.runId,
        "--assume-defaults",
        "--approve",
        "b".repeat(64),
      ],
      ollamaUnavailable: true,
    });
    expect(earlyApprove.code).not.toBe(0);
    expect(earlyApprove.stdout).toBe("");
    expect(earlyApprove.requests).toHaveLength(0);

    // Assume remaining defaults -> drafts in fresh child -> stops pending.
    const draftCli = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        explorePayload.runId,
        "--assume-defaults",
      ],
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep(
            buildDraftJson({
              goal: "Model tried rewriting goal",
              useDatesCheck: true,
            }),
          ),
        ]),
      },
    });
    expect(draftCli.timedOut).toBe(false);
    expect(draftCli.code, draftCli.stderr).toBe(0);
    const draftPayload = JSON.parse(draftCli.stdout) as DraftCliPayload;
    expect(draftPayload.state).toBe("pending");
    expect(draftPayload.receipt).toBeUndefined();
    expect(draftPayload.draftSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(draftPayload.nextCommand).toContain(
      `--approve ${draftPayload.draftSha256}`,
    );
    expect(draftPayload.review.goal).toBe("Reject impossible dates");
    expect(draftPayload.review.selectedApproach).toMatchObject({
      optionId: "B",
      source: "dismissed",
    });
    expect(draftPayload.review.assumptions).toMatchObject([
      { questionId: "Q1", optionId: "B", source: "dismissed" },
      { questionId: "Q2", optionId: "A", source: "defaulted" },
    ]);
    expect(draftPayload.review.baseline).toEqual({
      status: "none",
      message: "No baseline supplied. Checks unverified.",
    });
    expect(draftPayload.review.checks).toEqual([
      { id: "dates", command: "pnpm test dates" },
    ]);
    expect(draftPayload.review.coverage).toMatchObject([
      { criterionId: "C1", taskId: "T1", checkId: "dates" },
    ]);

    // Verify review ordering on stderr: assumptions before findings & baseline.
    const assumptionsIndex = draftCli.stderr.indexOf("Assumptions");
    const findingsIndex = draftCli.stderr.indexOf("Findings");
    const baselineIndex = draftCli.stderr.indexOf(
      "No baseline supplied. Checks unverified.",
    );
    const coverageIndex = draftCli.stderr.indexOf("Coverage");
    expect(assumptionsIndex).toBeGreaterThanOrEqual(0);
    expect(findingsIndex).toBeGreaterThan(assumptionsIndex);
    expect(baselineIndex).toBeGreaterThan(findingsIndex);
    expect(coverageIndex).toBeGreaterThan(baselineIndex);

    // Independently inspect exact draft.json bytes and mode.
    const planDir = join(fixture.birdHome, "plans", explorePayload.runId);
    const draftPath = join(planDir, "draft.json");
    const draftStat = await stat(draftPath);
    expect(draftStat.mode & 0o777).toBe(0o600);
    expect(await sha256File(draftPath)).toBe(draftPayload.draftSha256);

    // Offline status succeeds with zero requests.
    const statusPending = await fixture.runCli({
      args: ["--magpie-plan", "--resume", explorePayload.runId, "--status"],
      ollamaUnavailable: true,
    });
    expect(statusPending.code).toBe(0);
    expect(statusPending.requests).toHaveLength(0);
    expect(JSON.parse(statusPending.stdout)).toMatchObject({
      state: "pending",
      draftSha256: draftPayload.draftSha256,
    });
    expect(JSON.parse(statusPending.stdout).receipt).toBeUndefined();

    // Bad digest rejected offline with targeted `--status` hint.
    const badDigest = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        explorePayload.runId,
        "--approve",
        "0".repeat(64),
      ],
      ollamaUnavailable: true,
    });
    expect(badDigest.code).not.toBe(0);
    expect(badDigest.stdout).toBe("");
    expect(badDigest.stderr).toContain(
      `--resume ${explorePayload.runId} --status`,
    );
    expect(badDigest.requests).toHaveLength(0);

    // Exact digest approves offline with zero requests and yields receipt.
    const approvedCli = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        explorePayload.runId,
        "--approve",
        draftPayload.draftSha256,
      ],
      ollamaUnavailable: true,
    });
    expect(approvedCli.timedOut).toBe(false);
    expect(approvedCli.code, approvedCli.stderr).toBe(0);
    expect(approvedCli.requests).toHaveLength(0);
    expect(
      approvedCli.spawns.filter((record) => {
        return record.command !== "git";
      }),
    ).toHaveLength(0);
    const approvedPayload = JSON.parse(
      approvedCli.stdout,
    ) as ApprovedCliPayload;
    expect(approvedPayload.state).toBe("approved");
    expect(approvedPayload.receipt).toMatchObject({
      decision: "approved",
      draftSha256: draftPayload.draftSha256,
      source: "flag",
      runId: explorePayload.runId,
    });
    const decisionPath = join(planDir, "decision.json");
    const decisionStat = await stat(decisionPath);
    expect(decisionStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(decisionPath, "utf8"))).toEqual(
      approvedPayload.receipt,
    );

    // Double decision refused; only status permitted afterward.
    const doubleApprove = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        explorePayload.runId,
        "--approve",
        draftPayload.draftSha256,
      ],
      ollamaUnavailable: true,
    });
    expect(doubleApprove.code).not.toBe(0);
    expect(doubleApprove.stdout).toBe("");

    const declineAfterApprove = await fixture.runCli({
      args: ["--magpie-plan", "--resume", explorePayload.runId, "--decline"],
      ollamaUnavailable: true,
    });
    expect(declineAfterApprove.code).not.toBe(0);
    expect(declineAfterApprove.stdout).toBe("");

    const statusApproved = await fixture.runCli({
      args: ["--magpie-plan", "--resume", explorePayload.runId, "--status"],
      ollamaUnavailable: true,
    });
    expect(statusApproved.code).toBe(0);
    expect(statusApproved.requests).toHaveLength(0);
    expect(JSON.parse(statusApproved.stdout)).toMatchObject({
      state: "approved",
      receipt: approvedPayload.receipt,
    });
  }, 60_000);
});
