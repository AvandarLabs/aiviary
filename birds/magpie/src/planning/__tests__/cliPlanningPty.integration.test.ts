import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  makeReadToolCallFromOptions,
  closeTrackedFixtures,
  createTrackedFixture,
  listGuardRunDirectories,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  DEFAULT_GOAL,
  buildFullExplorationJson,
  buildDraftJson,
  assertCleanPtyTelemetry,
  assertLoopbackReachedNestedEngine,
  createStandardChatHandlers,
  findLiveProcessesByArgMarker,
  parseSingleStdoutPayload,
  ptyFixtures,
  seedDatesProject,
  stripRunMetadata,
} from "./cliPlanningPtyFixtureHelpers.ts";
import {
  assertFullPtyApprovalArtifacts,
  assertGateCancelLeavesPending,
  assertNonInteractiveFullOnPty,
  assertStillPendingNoDecision,
  createInterruptibleChatHandler,
  resumeAndLeavePendingOnPty,
  runInteractiveFullApprovePty,
  startFullAndCancelQuestionWithEscape,
} from "./cliPlanningPtyFlowHelpers.ts";

afterEach(async () => {
  await closeTrackedFixtures(ptyFixtures);
});

describe("magpie --magpie-plan real PTY integration", () => {
  it("enters omitted goal, selects full, dismisses recommended B, approves via PTY, restores termios, and matches pipe review", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    expect(await fixture.verifySinkReachable()).toBeGreaterThanOrEqual(1);

    const ptyResult = await runInteractiveFullApprovePty(fixture);
    assertCleanPtyTelemetry(ptyResult);
    expect(ptyResult.code, ptyResult.stderr).toBe(0);
    expect(ptyResult.stderr).toContain("Approve this spec and plan");
    assertLoopbackReachedNestedEngine(ptyResult);

    await assertFullPtyApprovalArtifacts({ fixture, ptyResult });
  }, 60_000);

  it("discards keys typed during drafting before the approval menu", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    const readyPath = join(fixture.root, "draft-response-ready");
    const releasePath = join(fixture.root, "draft-response-release");
    const result = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: {
        steps: [
          {
            waitForFile: readyPath,
            delayMs: 1_000,
            send: "j\r",
          },
          { writeFile: { path: releasePath, content: "release\n" } },
          { waitFor: "Leave pending", delayMs: 500, send: "\r" },
        ],
      },
      handlers: createStandardChatHandlers({
        callId: "queued_input",
        useDatesCheck: false,
        draftBarrier: { readyPath, releasePath },
      }),
    });
    assertCleanPtyTelemetry(result);
    expect(result.code, result.stderr).toBe(0);
    const payload = parseSingleStdoutPayload(result.stdout);
    expect(payload.state).toBe("pending");
    await assertStillPendingNoDecision({ fixture, runId: payload.runId });
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)(
    "renders the approval menu on an inherited TTY that cannot be reopened",
    async () => {
      const fixture = await createTrackedFixture({ tracked: ptyFixtures });
      await seedDatesProject(fixture.project);
      const result = await fixture.runCli({
        args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
        timeoutMs: 45_000,
        pty: {
          slaveMode: 0,
          steps: [{ waitFor: "Leave pending", send: "\r" }],
        },
        handlers: createStandardChatHandlers({
          callId: "blocking_input",
          useDatesCheck: false,
        }),
      });
      expect(result.stderr).toContain("Leave pending");
      assertCleanPtyTelemetry(result);
      expect(result.code, result.stderr).toBe(0);
      const payload = parseSingleStdoutPayload(result.stdout);
      expect(payload.state).toBe("pending");
      await assertStillPendingNoDecision({ fixture, runId: payload.runId });
    },
    60_000,
  );

  it("keeps long question menus within 60 columns and saves the highlighted choice", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    const exploration = JSON.parse(buildFullExplorationJson());
    exploration.questions[0].prompt = "Question ".repeat(25);
    exploration.questions[0].options[0].label = "First ".repeat(20);
    exploration.questions[0].options[1].label = "Second ".repeat(17);
    const result = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "full", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: {
        cols: 60,
        steps: [
          { waitFor: "Dismiss (assume recommended B)", send: "\x1b[B\x1b[B\r" },
          { waitFor: "Dismiss (assume recommended A)", send: "\r" },
          { waitFor: "Leave pending", send: "\r" },
        ],
      },
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "long_question",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(JSON.stringify(exploration)),
          createTextReplyStep(buildDraftJson(false)),
        ]),
      },
    });
    expect(result.code, result.stderr).toBe(0);
    assertCleanPtyTelemetry(result);
    // ANSI escape sequences are stripped to inspect visible menu rows.
    // oxlint-disable-next-line no-control-regex
    const clean = result.stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    const menu = clean.slice(clean.indexOf("Choose an answer for Q1"));
    expect(menu).toContain("Choose an answer for Q1");
    const rows = menu.split(/\r?\n/).slice(0, 5);
    expect(
      rows.every((row) => {
        return Array.from(row).length <= 60;
      }),
    ).toBe(true);
    expect(
      parseSingleStdoutPayload(result.stdout).review.assumptions,
    ).toMatchObject([{ questionId: "Q1", optionId: "B", source: "dismissed" }]);
  }, 60_000);

  it("selects standard depth and declines on a real PTY matching equivalent piped review", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    const ptyResult = await fixture.runCli({
      args: ["--magpie-plan", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: {
        steps: [
          { waitFor: "Select planning depth", send: "\x1b[B\r" },
          { waitFor: "Approve this spec and plan", send: "\x1b[B\x1b[B\r" },
        ],
      },
      handlers: createStandardChatHandlers({
        callId: "call_pty_std_read",
        useDatesCheck: false,
      }),
    });
    assertCleanPtyTelemetry(ptyResult);
    expect(ptyResult.code, ptyResult.stderr).toBe(0);
    const ptyPayload = parseSingleStdoutPayload(ptyResult.stdout);
    expect(ptyPayload).toMatchObject({
      state: "declined",
      review: { depth: "standard" },
    });
    expect(ptyPayload.receipt).toBeUndefined();
    expect(ptyPayload.review.selectedApproach).toBeUndefined();
    const decisionPath = join(
      fixture.birdHome,
      "plans",
      ptyPayload.runId,
      "decision.json",
    );
    expect(JSON.parse(await readFile(decisionPath, "utf8"))).toMatchObject({
      decision: "declined",
      draftSha256: ptyPayload.draftSha256,
      source: "terminal",
    });
    const pipeResult = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
      handlers: createStandardChatHandlers({
        callId: "call_pipe_std_read",
        useDatesCheck: false,
      }),
    });
    expect(pipeResult.code, pipeResult.stderr).toBe(0);
    expect(stripRunMetadata(ptyPayload.review)).toEqual(
      stripRunMetadata(parseSingleStdoutPayload(pipeResult.stdout).review),
    );
  }, 60_000);

  it("preserves B on question cancellation through resume, leaves pending on Enter, and cancels cleanly on q or Ctrl-C at the gate", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    const runId = await startFullAndCancelQuestionWithEscape(fixture);

    const cancelledQuestion = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId],
      timeoutMs: 30_000,
      ollamaUnavailable: true,
      pty: {
        steps: [{ waitFor: "Dismiss (assume recommended A)", send: "q" }],
      },
    });
    assertCleanPtyTelemetry(cancelledQuestion);
    expect(cancelledQuestion.code).not.toBe(0);
    expect(cancelledQuestion.stdout).toBe("");

    const pendingPayload = await resumeAndLeavePendingOnPty({
      fixture,
      runId,
    });
    expect(pendingPayload.state).toBe("pending");
    expect(pendingPayload.receipt).toBeUndefined();
    expect(pendingPayload.review.selectedApproach).toMatchObject({
      optionId: "B",
      source: "dismissed",
    });
    expect(pendingPayload.review.assumptions).toMatchObject([
      { questionId: "Q1", optionId: "B", source: "dismissed" },
    ]);
    await assertStillPendingNoDecision({ fixture, runId });
    await assertGateCancelLeavesPending({ fixture, runId, key: "q" });
    await assertGateCancelLeavesPending({ fixture, runId, key: "\x03" });
  }, 90_000);

  it("refuses approval on a real PTY when workspace drifts while the approval gate waits", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    const datePath = join(fixture.project, "src", "date.ts");

    const drifted = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: {
        steps: [
          {
            waitFor: "Approve this spec and plan",
            writeFile: { path: datePath, content: "return 'drifted'\n" },
            send: "\x1b[B\r",
          },
        ],
      },
      handlers: createStandardChatHandlers({
        callId: "call_pty_drift_read",
        useDatesCheck: false,
      }),
    });
    assertCleanPtyTelemetry(drifted);
    expect(drifted.code).not.toBe(0);
    expect(drifted.stdout).toBe("");
    expect(drifted.stderr).toContain("--magpie-plan");
    expect(drifted.stderr).toMatch(/drift|changed|Start a new planning run/i);

    const planDirs = await readdir(join(fixture.birdHome, "plans"));
    expect(planDirs).toHaveLength(1);
    await assertStillPendingNoDecision({ fixture, runId: planDirs[0] ?? "" });
  }, 60_000);

  it("forces non-interactive pipe behavior on a real PTY when --non-interactive is passed", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    await assertNonInteractiveFullOnPty(fixture);

    const standardPending = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--non-interactive",
        "--depth",
        "standard",
        "--goal",
        DEFAULT_GOAL,
      ],
      timeoutMs: 45_000,
      pty: { steps: [] },
      handlers: createStandardChatHandlers({
        callId: "call_pty_nonint_std",
        useDatesCheck: false,
      }),
    });
    assertCleanPtyTelemetry(standardPending);
    expect(standardPending.code, standardPending.stderr).toBe(0);
    expect(standardPending.stderr).not.toContain("Approve this spec and plan");
    const standardPayload = parseSingleStdoutPayload(standardPending.stdout);
    expect(standardPayload.state).toBe("pending");
    expect(standardPayload.receipt).toBeUndefined();
    await assertStillPendingNoDecision({
      fixture,
      runId: standardPayload.runId,
    });
  }, 90_000);

  it("aborts cleanly on Ctrl-C during generation with no leaked child process and no coding session", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);
    const chatStartedMarker = join(fixture.root, "chat-started.marker");

    const interrupted = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: { steps: [{ waitForFile: chatStartedMarker, send: "\x03" }] },
      handlers: { chat: createInterruptibleChatHandler(chatStartedMarker) },
    });
    assertCleanPtyTelemetry(interrupted);
    expect(interrupted.code).not.toBe(0);
    expect(interrupted.stdout).toBe("");
    expect(interrupted.chatRequests).toHaveLength(1);

    expect(await findLiveProcessesByArgMarker(fixture.root)).toEqual([]);
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual([]);
    await expect(
      stat(join(fixture.birdHome, "sessions")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const planEntries = await readdir(join(fixture.birdHome, "plans")).catch(
      () => {
        return [];
      },
    );
    expect(planEntries).toEqual([]);
  }, 60_000);

  it("reaps an idle waiting PTY prompt cleanly on timeout without leaking processes", async () => {
    const fixture = await createTrackedFixture({ tracked: ptyFixtures });
    await seedDatesProject(fixture.project);

    const timedOutRun = await fixture.runCli({
      args: ["--magpie-plan"],
      ollamaUnavailable: true,
      timeoutMs: 2_000,
      pty: { steps: [] },
    });
    expect(timedOutRun.timedOut).toBe(true);
    expect(timedOutRun.pty).toBeDefined();
    expect(timedOutRun.pty?.termiosRestored).toBe(true);
    expect(timedOutRun.stderr).toContain("What would you like Magpie to plan?");
    expect(await findLiveProcessesByArgMarker(fixture.root)).toEqual([]);
  }, 30_000);
});
