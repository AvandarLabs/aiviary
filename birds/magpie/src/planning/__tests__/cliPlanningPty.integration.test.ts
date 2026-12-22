import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  listGuardRunDirectories,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type {
  CliEndpointHandler,
  CliFixture,
  CliServerHandlers,
  RunCliResult,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";

const _execFileAsync = promisify(execFile);
const _fixtures: CliFixture[] = [];
const _DATES_CHECK_JSON = '[{"id":"dates","command":"pnpm test dates"}]';
const _DEFAULT_GOAL = "Reject impossible dates";

type PlanReceipt = {
  version: number;
  runId: string;
  decision: "approved" | "declined";
  draftSha256: string;
  source: "terminal" | "flag";
};

type PlanReviewAssumption = {
  questionId: string;
  optionId: string;
  source: string;
  reason: string;
  changeCondition: string;
};

type PlanReviewFinding = {
  observation: string;
  path: string;
  line: number;
  excerpt: string;
  citation: string;
};

type PlanReviewAnswer = {
  questionId: string;
  optionId: string;
  source: string;
};

type PlanReviewApproach = {
  questionId: string;
  optionId: string;
  source: string;
};

type PlanReviewScopeLimits = {
  sourceMode: string;
  cwd: string;
  treeDigest: string;
  eligiblePathCount: number;
  omittedListingCount: number;
  excludedListingCount: number;
  omissions: Record<string, number>;
  notes: string[];
};

type PlanReview = {
  goal: string;
  depth: string;
  assumptions: PlanReviewAssumption[];
  findings: PlanReviewFinding[];
  answers: PlanReviewAnswer[];
  selectedApproach?: PlanReviewApproach;
  baseline: Record<string, unknown>;
  criteria?: Array<{ id: string; statement: string }>;
  exclusions?: string[];
  tasks?: Array<{ id: string; action: string; files: string[] }>;
  targets?: string[];
  checks: Array<{ id: string; command: string }>;
  coverage?: Array<Record<string, unknown>>;
  scopeLimits: PlanReviewScopeLimits;
  draftSha256?: string;
};

type PlanCliPayload = {
  version: number;
  runId: string;
  state: string;
  questions?: Array<{ id: string }>;
  nextCommand?: string;
  draftSha256?: string;
  receipt?: PlanReceipt;
  review: PlanReview;
};

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Seeds the shared `src/date.ts` dates example inside `project`. */
async function _seedDatesProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
}

/** Creates the Q1 approach question recommending option B. */
function _createApproachQuestion(): Record<string, unknown> {
  return {
    id: "Q1",
    kind: "approach",
    prompt: "How should impossible calendar dates be reported?",
    options: [
      {
        id: "A",
        label: "Throw an exception",
        consequences: "Callers must wrap parseDate in try/catch.",
      },
      {
        id: "B",
        label: "Return a typed invalid-date result",
        consequences: "Callers handle validation without exceptions.",
      },
    ],
    recommendedOptionId: "B",
    recommendationReason: "Matches existing non-throwing null convention.",
    changeCondition: "Switch to throwing if callers expect fatal failures.",
  };
}

/** Creates the Q2 leap-year clarification question recommending option A. */
function _createLeapYearQuestion(): Record<string, unknown> {
  return {
    id: "Q2",
    kind: "clarification",
    prompt: "Should leap-year checks enforce Gregorian century rules?",
    options: [
      {
        id: "A",
        label: "Enforce full Gregorian leap rules",
        consequences: "Rejects 1900-02-29 while accepting 2000-02-29.",
      },
      {
        id: "B",
        label: "Check divisible by 4 only",
        consequences: "Simpler logic but misclassifies century years.",
      },
    ],
    recommendedOptionId: "A",
    recommendationReason: "Standard ISO-8601 calendars use Gregorian rules.",
    changeCondition: "Use simpler rule only for legacy Julian inputs.",
  };
}

/** Builds a valid `full` exploration JSON string recommending B on Q1. */
function _buildFullExplorationJson(): string {
  return JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser currently returns null for invalid inputs.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [_createApproachQuestion(), _createLeapYearQuestion()],
  });
}

/** Builds a valid `standard` exploration JSON string with zero questions. */
function _buildStandardExplorationJson(): string {
  return JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser returns null on line 1.",
        path: "src/date.ts",
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [],
  });
}

/** Builds a valid joint spec and implementation plan JSON string. */
function _buildDraftJson(useDatesCheck: boolean): string {
  const link = useDatesCheck
    ? { criterionId: "C1", checkId: "dates" }
    : {
        criterionId: "C1",
        manual: {
          steps: "Call parseDate('2026-02-30') in node.",
          expected: "Returns invalid-date result.",
        },
      };
  return JSON.stringify({
    version: 1,
    spec: {
      goal: _DEFAULT_GOAL,
      criteria: [
        {
          id: "C1",
          statement: "February 30 returns an invalid-date result.",
        },
      ],
      exclusions: ["Do not add timezone parsing in this change."],
    },
    plan: {
      tasks: [
        {
          id: "T1",
          action: "Validate calendar month length in src/date.ts.",
          files: ["src/date.ts"],
          links: [link],
        },
      ],
    },
  });
}

/** Creates standard-depth read, explore, and draft chat handlers. */
function _createStandardChatHandlers(
  options: Readonly<{ callId: string; useDatesCheck: boolean }>,
): CliServerHandlers {
  return {
    chat: createScriptedChatHandler([
      createToolCallStep(
        makeReadToolCallFromOptions({
          id: options.callId,
          path: "src/date.ts",
        }),
      ),
      createTextReplyStep(_buildStandardExplorationJson()),
      createTextReplyStep(_buildDraftJson(options.useDatesCheck)),
    ]),
  };
}

/** Parses exactly one JSON line from stdout. */
function _parseSingleStdoutPayload(stdout: string): PlanCliPayload {
  const lines = stdout
    .trimEnd()
    .split("\n")
    .filter((line) => {
      return line.length > 0;
    });
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "") as PlanCliPayload;
}

/** Computes SHA-256 hex digest over raw bytes of `filePath`. */
async function _sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/** Strips run-specific digests so PTY and pipe reviews compare semantically. */
function _stripRunMetadata(
  review: Readonly<PlanReview>,
): Record<string, unknown> {
  const { draftSha256: _ignoredDraft, scopeLimits, ...rest } = review;
  const { treeDigest: _ignoredTree, ...semanticScope } = scopeLimits;
  return {
    ...rest,
    scopeLimits: semanticScope,
  };
}

/** Asserts PTY telemetry completed cleanly and restored terminal flags. */
function _assertCleanPtyTelemetry(result: Readonly<RunCliResult>): void {
  expect(result.timedOut).toBe(false);
  expect(result.pty).toBeDefined();
  expect(result.pty?.scriptError).toBeUndefined();
  expect(result.pty?.termiosRestored).toBe(true);
  expect(result.pty?.termiosAfter).toEqual(result.pty?.termiosBefore);
}

/** Asserts loopback reached nested launcher & pinned pi with no extra net. */
function _assertLoopbackReachedNestedEngine(
  result: Readonly<RunCliResult>,
): void {
  const planChildSpawns = result.spawns.filter((record) => {
    return (
      record.role === "wrapper" && record.args.includes("--magpie-plan-rpc")
    );
  });
  const piChildSpawns = result.spawns.filter((record) => {
    return (
      record.role === "child" &&
      record.args.some((arg) => {
        return arg.includes("pi-coding-agent");
      })
    );
  });
  expect(planChildSpawns).toHaveLength(1);
  expect(piChildSpawns.length).toBeGreaterThanOrEqual(1);
  expect(
    result.requests.some((request) => {
      return request.path === "/api/tags";
    }),
  ).toBe(true);
  expect(
    result.requests.some((request) => {
      return request.path === "/api/show";
    }),
  ).toBe(true);
  expect(
    result.requests.some((request) => {
      return request.path === "/api/ps";
    }),
  ).toBe(true);
  expect(result.unexpectedRequests).toEqual([]);
  expect(result.sinkHits).toBe(0);
}

/** Lists live OS processes whose argv references `marker`. */
async function _findLiveProcessesByArgMarker(
  marker: string,
): Promise<string[]> {
  const output = await _execFileAsync("ps", ["-Ao", "pid=,args="], {
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return output.stdout
    .split("\n")
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line.length > 0 && line.includes(marker);
    });
}

/** Runs Stage 1 exploration in pipe mode for full-depth parity checks. */
async function _runPipeFullExplore(
  fixture: Readonly<CliFixture>,
): Promise<PlanCliPayload> {
  const explored = await fixture.runCli({
    args: [
      "--magpie-plan",
      "--goal",
      _DEFAULT_GOAL,
      "--depth",
      "full",
      "--magpie-checks",
      _DATES_CHECK_JSON,
    ],
    handlers: {
      chat: createScriptedChatHandler([
        createToolCallStep(
          makeReadToolCallFromOptions({
            id: "call_pipe_full_read",
            path: "src/date.ts",
          }),
        ),
        createTextReplyStep(_buildFullExplorationJson()),
      ]),
    },
  });
  expect(explored.code, explored.stderr).toBe(0);
  return _parseSingleStdoutPayload(explored.stdout);
}

/** Runs the equivalent pipe/flag full-depth flow for semantic comparison. */
async function _runEquivalentPipeFullFlow(
  fixture: Readonly<CliFixture>,
): Promise<PlanCliPayload> {
  const exploredPayload = await _runPipeFullExplore(fixture);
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
        createTextReplyStep(_buildDraftJson(true)),
      ]),
    },
  });
  expect(drafted.code, drafted.stderr).toBe(0);
  const draftedPayload = _parseSingleStdoutPayload(drafted.stdout);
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
  return _parseSingleStdoutPayload(approved.stdout);
}

/** Runs the full interactive approval PTY run with omitted goal. */
async function _runInteractiveFullApprovePty(
  fixture: Readonly<CliFixture>,
): Promise<RunCliResult> {
  return fixture.runCli({
    args: ["--magpie-plan", "--magpie-checks", _DATES_CHECK_JSON],
    timeoutMs: 45_000,
    pty: {
      steps: [
        {
          waitFor: "What would you like Magpie to plan?",
          send: `${_DEFAULT_GOAL}\r`,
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
        createTextReplyStep(_buildFullExplorationJson()),
        createTextReplyStep(_buildDraftJson(true)),
      ]),
    },
  });
}

/** Verifies saved draft digest, decision file, and offline approved status. */
async function _assertApprovedDiskAndStatus(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    payload: Readonly<PlanCliPayload>;
  }>,
): Promise<void> {
  const { fixture, payload } = options;
  const planDir = join(fixture.birdHome, "plans", payload.runId);
  expect(await _sha256File(join(planDir, "draft.json"))).toBe(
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
  expect(_parseSingleStdoutPayload(statusResult.stdout)).toMatchObject({
    state: "approved",
    receipt: payload.receipt,
  });
}

/** Checks saved draft, receipt, status, and pipe parity after PTY approval. */
async function _assertFullPtyApprovalArtifacts(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    ptyResult: Readonly<RunCliResult>;
  }>,
): Promise<void> {
  const { fixture, ptyResult } = options;
  const ptyPayload = _parseSingleStdoutPayload(ptyResult.stdout);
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
  await _assertApprovedDiskAndStatus({ fixture, payload: ptyPayload });
  const pipePayload = await _runEquivalentPipeFullFlow(fixture);
  expect(pipePayload.receipt?.source).toBe("flag");
  expect(_stripRunMetadata(ptyPayload.review)).toEqual(
    _stripRunMetadata(pipePayload.review),
  );
}

/** Verifies no `decision.json` exists for `runId` and status is `pending`. */
async function _assertStillPendingNoDecision(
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
  const statusPayload = _parseSingleStdoutPayload(statusCli.stdout);
  expect(statusPayload.state).toBe("pending");
  expect(statusPayload.receipt).toBeUndefined();
}

/** Dismisses Q1 B, cancels Q2 with Escape, and returns the saved `runId`. */
async function _startFullAndCancelQuestionWithEscape(
  fixture: Readonly<CliFixture>,
): Promise<string> {
  const escaped = await fixture.runCli({
    args: ["--magpie-plan", "--depth", "full", "--goal", _DEFAULT_GOAL],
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
        createTextReplyStep(_buildFullExplorationJson()),
      ]),
    },
  });
  _assertCleanPtyTelemetry(escaped);
  expect(escaped.code).not.toBe(0);
  expect(escaped.stdout).toBe("");
  const runIdMatch = /--resume ([0-9a-f]{32})/.exec(escaped.stderr);
  expect(runIdMatch).not.toBeNull();
  return runIdMatch?.[1] ?? "";
}

/** Resumes a pending gate on a PTY and cancels with `key`. */
async function _assertGateCancelLeavesPending(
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
  _assertCleanPtyTelemetry(cancelled);
  expect(cancelled.code).not.toBe(0);
  expect(cancelled.stdout).toBe("");
  await _assertStillPendingNoDecision({
    fixture: options.fixture,
    runId: options.runId,
  });
}

/** Creates an SSE handler that signals `markerPath` and waits for close. */
function _createInterruptibleChatHandler(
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
async function _assertNonInteractiveFullOnPty(
  fixture: Readonly<CliFixture>,
): Promise<void> {
  const missingGoal = await fixture.runCli({
    args: ["--magpie-plan", "--non-interactive"],
    ollamaUnavailable: true,
    timeoutMs: 20_000,
    pty: { steps: [] },
  });
  _assertCleanPtyTelemetry(missingGoal);
  expect(missingGoal.code).not.toBe(0);
  expect(missingGoal.stdout).toBe("");
  expect(missingGoal.stderr).toContain("--goal");
  expect(missingGoal.requests).toHaveLength(0);

  const fullQuestions = await fixture.runCli({
    args: ["--magpie-plan", "--non-interactive", "--goal", _DEFAULT_GOAL],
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
        createTextReplyStep(_buildFullExplorationJson()),
      ]),
    },
  });
  _assertCleanPtyTelemetry(fullQuestions);
  expect(fullQuestions.code, fullQuestions.stderr).toBe(0);
  const fullPayload = _parseSingleStdoutPayload(fullQuestions.stdout);
  expect(fullPayload.state).toBe("questions");
  expect(fullPayload.review.depth).toBe("full");
}

/** Resumes `runId` on a PTY, finishes Q2, and presses Enter for pending. */
async function _resumeAndLeavePendingOnPty(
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
        createTextReplyStep(_buildDraftJson(false)),
      ]),
    },
  });
  _assertCleanPtyTelemetry(resumed);
  expect(resumed.code, resumed.stderr).toBe(0);
  return _parseSingleStdoutPayload(resumed.stdout);
}

describe("magpie --magpie-plan real PTY integration", () => {
  it("enters omitted goal, selects full, dismisses recommended B, approves via PTY, restores termios, and matches pipe review", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);
    expect(await fixture.verifySinkReachable()).toBeGreaterThanOrEqual(1);

    const ptyResult = await _runInteractiveFullApprovePty(fixture);
    _assertCleanPtyTelemetry(ptyResult);
    expect(ptyResult.code, ptyResult.stderr).toBe(0);
    expect(ptyResult.stderr).toContain("Approve this spec and plan");
    _assertLoopbackReachedNestedEngine(ptyResult);

    await _assertFullPtyApprovalArtifacts({ fixture, ptyResult });
  }, 60_000);

  it("selects standard depth and declines on a real PTY matching equivalent piped review", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);
    const ptyResult = await fixture.runCli({
      args: ["--magpie-plan", "--goal", _DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: {
        steps: [
          { waitFor: "Select planning depth", send: "\x1b[B\r" },
          { waitFor: "Approve this spec and plan", send: "\x1b[B\x1b[B\r" },
        ],
      },
      handlers: _createStandardChatHandlers({
        callId: "call_pty_std_read",
        useDatesCheck: false,
      }),
    });
    _assertCleanPtyTelemetry(ptyResult);
    expect(ptyResult.code, ptyResult.stderr).toBe(0);
    const ptyPayload = _parseSingleStdoutPayload(ptyResult.stdout);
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
      args: ["--magpie-plan", "--depth", "standard", "--goal", _DEFAULT_GOAL],
      handlers: _createStandardChatHandlers({
        callId: "call_pipe_std_read",
        useDatesCheck: false,
      }),
    });
    expect(pipeResult.code, pipeResult.stderr).toBe(0);
    expect(_stripRunMetadata(ptyPayload.review)).toEqual(
      _stripRunMetadata(_parseSingleStdoutPayload(pipeResult.stdout).review),
    );
  }, 60_000);

  it("handles question cancellation keeping B through resume, Enter leaving pending, and q or Ctrl-C cancellation at the gate", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);
    const runId = await _startFullAndCancelQuestionWithEscape(fixture);

    const cancelledQuestion = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId],
      timeoutMs: 30_000,
      ollamaUnavailable: true,
      pty: {
        steps: [{ waitFor: "Dismiss (assume recommended A)", send: "q" }],
      },
    });
    _assertCleanPtyTelemetry(cancelledQuestion);
    expect(cancelledQuestion.code).not.toBe(0);
    expect(cancelledQuestion.stdout).toBe("");

    const pendingPayload = await _resumeAndLeavePendingOnPty({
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
    await _assertStillPendingNoDecision({ fixture, runId });
    await _assertGateCancelLeavesPending({ fixture, runId, key: "q" });
    await _assertGateCancelLeavesPending({ fixture, runId, key: "\x03" });
  }, 90_000);

  it("refuses approval on a real PTY when workspace drifts while the approval gate waits", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);
    const datePath = join(fixture.project, "src", "date.ts");

    const drifted = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", _DEFAULT_GOAL],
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
      handlers: _createStandardChatHandlers({
        callId: "call_pty_drift_read",
        useDatesCheck: false,
      }),
    });
    _assertCleanPtyTelemetry(drifted);
    expect(drifted.code).not.toBe(0);
    expect(drifted.stdout).toBe("");
    expect(drifted.stderr).toContain("--magpie-plan");
    expect(drifted.stderr).toMatch(/drift|changed|Start a new planning run/i);

    const planDirs = await readdir(join(fixture.birdHome, "plans"));
    expect(planDirs).toHaveLength(1);
    await _assertStillPendingNoDecision({ fixture, runId: planDirs[0] ?? "" });
  }, 60_000);

  it("forces non-interactive pipe behavior on a real PTY when --non-interactive is passed", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);
    await _assertNonInteractiveFullOnPty(fixture);

    const standardPending = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--non-interactive",
        "--depth",
        "standard",
        "--goal",
        _DEFAULT_GOAL,
      ],
      timeoutMs: 45_000,
      pty: { steps: [] },
      handlers: _createStandardChatHandlers({
        callId: "call_pty_nonint_std",
        useDatesCheck: false,
      }),
    });
    _assertCleanPtyTelemetry(standardPending);
    expect(standardPending.code, standardPending.stderr).toBe(0);
    expect(standardPending.stderr).not.toContain("Approve this spec and plan");
    const standardPayload = _parseSingleStdoutPayload(standardPending.stdout);
    expect(standardPayload.state).toBe("pending");
    expect(standardPayload.receipt).toBeUndefined();
    await _assertStillPendingNoDecision({
      fixture,
      runId: standardPayload.runId,
    });
  }, 90_000);

  it("aborts cleanly on Ctrl-C during generation with no leaked child process and no coding session", async () => {
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);
    const chatStartedMarker = join(fixture.root, "chat-started.marker");

    const interrupted = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--goal", _DEFAULT_GOAL],
      timeoutMs: 45_000,
      pty: { steps: [{ waitForFile: chatStartedMarker, send: "\x03" }] },
      handlers: { chat: _createInterruptibleChatHandler(chatStartedMarker) },
    });
    _assertCleanPtyTelemetry(interrupted);
    expect(interrupted.code).not.toBe(0);
    expect(interrupted.stdout).toBe("");
    expect(interrupted.chatRequests).toHaveLength(1);

    expect(await _findLiveProcessesByArgMarker(fixture.root)).toEqual([]);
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
    const fixture = await createTrackedFixture({ tracked: _fixtures });
    await _seedDatesProject(fixture.project);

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
    expect(await _findLiveProcessesByArgMarker(fixture.root)).toEqual([]);
  }, 30_000);
});
