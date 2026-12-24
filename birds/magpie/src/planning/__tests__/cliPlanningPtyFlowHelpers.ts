import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type {
  CliEndpointHandler,
  CliFixture,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  DATES_CHECK_JSON,
  DEFAULT_GOAL,
  assertCleanPtyTelemetry,
  buildDraftJson,
  buildFullExplorationJson,
  parseSingleStdoutPayload,
  sha256File,
  stripRunMetadata,
} from "./cliPlanningPtyFixtureHelpers.ts";
import type { PlanCliPayload, PlanReceipt } from "./cliPlanningPty.types.ts";

/** Starts full-depth exploration through the piped CLI fixture. */
export async function runPipeFullExplore(
  fixture: Readonly<CliFixture>,
): Promise<PlanCliPayload> {
  const explored = await fixture.runCli({
    args: [
      "--magpie-plan",
      "--goal",
      DEFAULT_GOAL,
      "--depth",
      "full",
      "--magpie-checks",
      DATES_CHECK_JSON,
    ],
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(
          makeReadToolCallFromOptions({
            id: "call_pipe_full_read",
            path: "src/date.ts",
          }),
        ),
        createTextReplyStep(buildFullExplorationJson()),
      ]),
    },
  });
  expect(explored.code, explored.stderr).toBe(0);
  return parseSingleStdoutPayload(explored.stdout);
}

/** Runs the equivalent pipe/flag full-depth flow for semantic comparison. */
export async function runEquivalentPipeFullFlow(
  fixture: Readonly<CliFixture>,
): Promise<PlanCliPayload> {
  const exploredPayload = await runPipeFullExplore(fixture);
  const drafted = await fixture.runCli({
    args: [
      "--magpie-plan",
      "--resume",
      exploredPayload.runId,
      "--answers",
      '{"Q1":"dismiss","Q2":"A"}',
    ],
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep(buildDraftJson(true)),
      ]),
    },
  });
  expect(drafted.code, drafted.stderr).toBe(0);
  const draftedPayload = parseSingleStdoutPayload(drafted.stdout);
  const approved = await fixture.runCli({
    args: [
      "--magpie-plan",
      "--resume",
      exploredPayload.runId,
      "--approve",
      draftedPayload.draftSha256 ?? "",
    ],
    ollamaUnavailable: true,
  });
  expect(approved.code, approved.stderr).toBe(0);
  return parseSingleStdoutPayload(approved.stdout);
}

/** Runs the full interactive approval PTY run with omitted goal. */
export async function runInteractiveFullApprovePty(
  fixture: Readonly<CliFixture>,
): Promise<RunCliResult> {
  return fixture.runCli({
    args: ["--magpie-plan", "--magpie-checks", DATES_CHECK_JSON],
    timeoutMs: 45_000,
    pty: {
      steps: [
        {
          waitFor: "What would you like Magpie to plan?",
          send: `${DEFAULT_GOAL}\r`,
        },
        { waitFor: "Select planning depth", send: "\r" },
        { waitFor: "Dismiss (assume recommended B)", send: "\x1b[B\x1b[B\r" },
        { waitFor: "Dismiss (assume recommended A)", send: "\r" },
        { waitFor: "Approve this spec and plan", send: "\x1b[B\r" },
      ],
    },
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(
          makeReadToolCallFromOptions({
            id: "call_pty_full_read",
            path: "src/date.ts",
          }),
        ),
        createTextReplyStep(buildFullExplorationJson()),
        createTextReplyStep(buildDraftJson(true)),
      ]),
    },
  });
}

/** Verifies saved draft digest, decision file, and offline approved status. */
export async function assertApprovedDiskAndStatus(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    payload: Readonly<PlanCliPayload>;
  }>,
): Promise<void> {
  const { fixture, payload } = options;
  const planDir = join(fixture.birdHome, "plans", payload.runId);
  expect(await sha256File(join(planDir, "draft.json"))).toBe(
    payload.draftSha256,
  );
  const decisionOnDisk = JSON.parse(
    await readFile(join(planDir, "decision.json"), "utf8"),
  ) as PlanReceipt;
  expect(decisionOnDisk).toEqual(payload.receipt);

  const statusResult = await fixture.runCli({
    args: ["--magpie-plan", "--resume", payload.runId, "--status"],
    ollamaUnavailable: true,
  });
  expect(statusResult.code).toBe(0);
  expect(statusResult.requests).toHaveLength(0);
  expect(parseSingleStdoutPayload(statusResult.stdout)).toMatchObject({
    state: "approved",
    receipt: payload.receipt,
  });
}

/** Checks saved draft, receipt, status, and pipe parity after PTY approval. */
export async function assertFullPtyApprovalArtifacts(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    ptyResult: Readonly<RunCliResult>;
  }>,
): Promise<void> {
  const { fixture, ptyResult } = options;
  const ptyPayload = parseSingleStdoutPayload(ptyResult.stdout);
  expect(ptyPayload.state).toBe("approved");
  expect(ptyPayload.receipt).toMatchObject({
    decision: "approved",
    draftSha256: ptyPayload.draftSha256,
    source: "terminal",
    runId: ptyPayload.runId,
  });
  expect(ptyPayload.review.selectedApproach).toMatchObject({
    questionId: "Q1",
    optionId: "B",
    source: "dismissed",
  });
  expect(ptyPayload.review.assumptions).toMatchObject([
    { questionId: "Q1", optionId: "B", source: "dismissed" },
  ]);
  await assertApprovedDiskAndStatus({ fixture, payload: ptyPayload });
  const pipePayload = await runEquivalentPipeFullFlow(fixture);
  expect(pipePayload.receipt?.source).toBe("flag");
  expect(stripRunMetadata(ptyPayload.review)).toEqual(
    stripRunMetadata(pipePayload.review),
  );
}

/** Verifies no `decision.json` exists for `runId` and status is `pending`. */
export async function assertStillPendingNoDecision(
  options: Readonly<{ fixture: Readonly<CliFixture>; runId: string }>,
): Promise<void> {
  const decisionPath = join(
    options.fixture.birdHome,
    "plans",
    options.runId,
    "decision.json",
  );
  await expect(stat(decisionPath)).rejects.toMatchObject({ code: "ENOENT" });
  const statusCli = await options.fixture.runCli({
    args: ["--magpie-plan", "--resume", options.runId, "--status"],
    ollamaUnavailable: true,
  });
  expect(statusCli.code).toBe(0);
  const statusPayload = parseSingleStdoutPayload(statusCli.stdout);
  expect(statusPayload.state).toBe("pending");
  expect(statusPayload.receipt).toBeUndefined();
}

/** Dismisses Q1 B, cancels Q2 with Escape, and returns the saved `runId`. */
export async function startFullAndCancelQuestionWithEscape(
  fixture: Readonly<CliFixture>,
): Promise<string> {
  const escaped = await fixture.runCli({
    args: ["--magpie-plan", "--depth", "full", "--goal", DEFAULT_GOAL],
    timeoutMs: 45_000,
    pty: {
      steps: [
        { waitFor: "Dismiss (assume recommended B)", send: "jj\r" },
        { waitFor: "Dismiss (assume recommended A)", send: "\x1b" },
      ],
    },
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(
          makeReadToolCallFromOptions({
            id: "call_pty_cancel_read",
            path: "src/date.ts",
          }),
        ),
        createTextReplyStep(buildFullExplorationJson()),
      ]),
    },
  });
  assertCleanPtyTelemetry(escaped);
  expect(escaped.code).not.toBe(0);
  expect(escaped.stdout).toBe("");
  const runIdMatch = /--resume ([0-9a-f]{32})/.exec(escaped.stderr);
  expect(runIdMatch).not.toBeNull();
  return runIdMatch?.[1] ?? "";
}

/** Resumes a pending gate on a PTY and cancels with `key`. */
export async function assertGateCancelLeavesPending(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    runId: string;
    key: string;
  }>,
): Promise<void> {
  const cancelled = await options.fixture.runCli({
    args: ["--magpie-plan", "--resume", options.runId],
    timeoutMs: 30_000,
    ollamaUnavailable: true,
    pty: {
      steps: [{ waitFor: "Approve this spec and plan", send: options.key }],
    },
  });
  assertCleanPtyTelemetry(cancelled);
  expect(cancelled.code).not.toBe(0);
  expect(cancelled.stdout).toBe("");
  await assertStillPendingNoDecision({
    fixture: options.fixture,
    runId: options.runId,
  });
}

/** Creates an SSE handler that signals `markerPath` and waits for close. */
export function createInterruptibleChatHandler(
  markerPath: string,
): CliEndpointHandler {
  return () => {
    return {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      stream: async (response) => {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.write(": generation started\n\n");
        await writeFile(markerPath, "STARTED\n", "utf8");
        await new Promise<void>((resolvePromise) => {
          const timer = setTimeout(resolvePromise, 15_000);
          timer.unref?.();
          response.once("close", () => {
            clearTimeout(timer);
            resolvePromise();
          });
        });
      },
    };
  };
}

/** Checks `--non-interactive` on a PTY rejects missing goal & stays piped. */
export async function assertNonInteractiveFullOnPty(
  fixture: Readonly<CliFixture>,
): Promise<void> {
  const missingGoal = await fixture.runCli({
    args: ["--magpie-plan", "--non-interactive"],
    ollamaUnavailable: true,
    timeoutMs: 20_000,
    pty: { steps: [] },
  });
  assertCleanPtyTelemetry(missingGoal);
  expect(missingGoal.code).not.toBe(0);
  expect(missingGoal.stdout).toBe("");
  expect(missingGoal.stderr).toContain("--goal");
  expect(missingGoal.requests).toHaveLength(0);

  const fullQuestions = await fixture.runCli({
    args: ["--magpie-plan", "--non-interactive", "--goal", DEFAULT_GOAL],
    timeoutMs: 45_000,
    pty: { steps: [] },
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(
          makeReadToolCallFromOptions({
            id: "call_pty_nonint_full",
            path: "src/date.ts",
          }),
        ),
        createTextReplyStep(buildFullExplorationJson()),
      ]),
    },
  });
  assertCleanPtyTelemetry(fullQuestions);
  expect(fullQuestions.code, fullQuestions.stderr).toBe(0);
  const fullPayload = parseSingleStdoutPayload(fullQuestions.stdout);
  expect(fullPayload.state).toBe("questions");
  expect(fullPayload.review.depth).toBe("full");
}

/** Resumes `runId` on a PTY, finishes Q2, and presses Enter for pending. */
export async function resumeAndLeavePendingOnPty(
  options: Readonly<{ fixture: Readonly<CliFixture>; runId: string }>,
): Promise<PlanCliPayload> {
  const resumed = await options.fixture.runCli({
    args: ["--magpie-plan", "--resume", options.runId],
    timeoutMs: 45_000,
    pty: {
      steps: [
        { waitFor: "Dismiss (assume recommended A)", send: "\r" },
        { waitFor: "Approve this spec and plan", send: "\r" },
      ],
    },
    handlers: {
      chat: createScriptedChatHandler([
        createTextReplyStep(buildDraftJson(false)),
      ]),
    },
  });
  assertCleanPtyTelemetry(resumed);
  expect(resumed.code, resumed.stderr).toBe(0);
  return parseSingleStdoutPayload(resumed.stdout);
}
