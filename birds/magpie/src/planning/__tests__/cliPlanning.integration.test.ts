import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  listGuardRunDirectories,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { MAGPIE_MAIN_PATH } from "../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { runPlanning } from "../runPlanning.ts";
import { readPlan } from "../store/storeHelpers.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";

const fixtures: CliFixture[] = [];

const DATES_CHECK_JSON = '[{"id":"dates","command":"pnpm test dates"}]';
const PASSING_CHECK_JSON = '[{"id":"dates","command":"test -s src/date.ts"}]';

type FullExplorationJsonOptions = {
  path?: string;
  optionBLabel?: string;
  optionBConsequences?: string;
  reason?: string;
  changeCondition?: string;
};

type ExploreCliPayload = {
  version: number;
  runId: string;
  state: string;
  questions: Array<{ id: string }>;
  nextCommand: string;
  draftSha256?: string;
  receipt?: unknown;
  review: {
    depth: string;
    goal: string;
    checks: Array<{ id: string; command: string }>;
  };
};

type DraftReviewSummary = {
  goal: string;
  assumptions: Array<{
    questionId: string;
    optionId: string;
    source: string;
  }>;
  selectedApproach?: { optionId: string; source: string };
  baseline: { status: string; message?: string };
  checks: Array<{ id: string; command: string }>;
  coverage: Array<{
    criterionId: string;
    taskId: string;
    checkId?: string;
  }>;
};

type DraftCliPayload = {
  version: number;
  runId: string;
  state: string;
  draftSha256: string;
  nextCommand: string;
  receipt?: unknown;
  review: DraftReviewSummary;
};

type ApprovedReceiptPayload = {
  decision: string;
  draftSha256: string;
  source: string;
  runId: string;
};

type ApprovedCliPayload = {
  state: string;
  draftSha256: string;
  receipt: ApprovedReceiptPayload;
};

type StandardDraftCliPayload = {
  runId: string;
  state: string;
  draftSha256: string;
  receipt?: unknown;
  review: { goal: string; depth: string; selectedApproach?: unknown };
};

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTrackedFixtures(fixtures);
});

/** Seeds the shared `src/date.ts` dates example inside `project`. */
async function _seedDatesProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
}

/** Creates the Q1 approach comparison question recommending option B. */
function _createApproachQuestion(
  options?: Readonly<FullExplorationJsonOptions>,
): Record<string, unknown> {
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
        label: options?.optionBLabel ?? "Return a typed invalid-date result",
        consequences:
          options?.optionBConsequences ??
          "Callers handle validation without exceptions.",
      },
    ],
    recommendedOptionId: "B",
    recommendationReason:
      options?.reason ?? "Matches existing non-throwing null convention.",
    changeCondition:
      options?.changeCondition ??
      "Switch to throwing if callers expect fatal parser failures.",
  };
}

/** Creates the Q2 Gregorian leap-year clarification question. */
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

/** Builds a valid `full` exploration response recommending B on Q1. */
function _buildFullExplorationJson(
  options?: Readonly<FullExplorationJsonOptions>,
): string {
  const citedPath = options?.path ?? "src/date.ts";
  return JSON.stringify({
    version: 1,
    findings: [
      {
        observation: "Date parser currently returns null for invalid inputs.",
        path: citedPath,
        line: 1,
        excerpt: "return null",
      },
    ],
    questions: [_createApproachQuestion(options), _createLeapYearQuestion()],
  });
}

/** Builds a valid `standard` exploration response with zero questions. */
function _buildStandardZeroQuestionsJson(): string {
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

/** Builds a valid joint spec and plan response referencing optional checks. */
function _buildDraftJson(options: {
  goal: string;
  useDatesCheck: boolean;
}): string {
  const link = options.useDatesCheck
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
      goal: options.goal,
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

/** Computes raw SHA-256 hex digest over a file on disk. */
async function _sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/** Captures stdout/stderr writes during one direct `runPlanning` call. */
async function _captureDirectRunPlanning(
  options: Parameters<typeof runPlanning>[0],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ): boolean => {
    stdoutChunks.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  }) as typeof process.stdout.write);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ): boolean => {
    stderrChunks.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return true;
  }) as typeof process.stderr.write);
  try {
    const code = await runPlanning(options);
    return {
      code,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

describe("magpie --magpie-plan real CLI integration", () => {
  it("makes zero requests and never waits on stdin for help, version, and bad grammar", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await _seedDatesProject(fixture.project);

    const helpResult = await fixture.runCli({
      args: ["--magpie-plan", "--help"],
      ollamaUnavailable: true,
    });
    expect(helpResult.timedOut).toBe(false);
    expect(helpResult.code).toBe(0);
    expect(helpResult.stdout).toContain("--magpie-plan");
    expect(helpResult.requests).toHaveLength(0);
    expect(helpResult.spawns).toHaveLength(0);

    const versionResult = await fixture.runCli({
      args: ["--magpie-plan", "--version"],
      ollamaUnavailable: true,
    });
    expect(versionResult.timedOut).toBe(false);
    expect(versionResult.code).toBe(0);
    expect(versionResult.stdout).toMatch(/^magpie \d+\.\d+\.\d+/);
    expect(versionResult.requests).toHaveLength(0);
    expect(versionResult.spawns).toHaveLength(0);

    const missingGoal = await fixture.runCli({
      args: ["--magpie-plan"],
      ollamaUnavailable: true,
    });
    expect(missingGoal.timedOut).toBe(false);
    expect(missingGoal.code).not.toBe(0);
    expect(missingGoal.stdout).toBe("");
    expect(missingGoal.stderr).toContain("--goal");
    expect(missingGoal.requests).toHaveLength(0);
    expect(missingGoal.spawns).toHaveLength(0);

    const badInvocations: ReadonlyArray<readonly string[]> = [
      ["--magpie-plan=bad"],
      ["--magpie-plan", "--magpie-plan"],
      ["--magpie-plan", "--model", "ollama/other"],
      ["--magpie-plan", "-a"],
      ["--magpie-plan", "--approve"],
      ["--magpie-plan", "--goal", "Fix dates", "--approve", "a".repeat(64)],
      ["--magpie-plan", "--unknown-flag"],
      ["--magpie-plan", "--baseline-run", "0123456789abcdef"],
    ];
    await badInvocations.reduce<Promise<void>>(async (chain, args) => {
      await chain;
      const bad = await fixture.runCli({ args, ollamaUnavailable: true });
      expect(bad.timedOut, `args=${JSON.stringify(args)}`).toBe(false);
      expect(bad.code, `args=${JSON.stringify(args)}`).not.toBe(0);
      expect(bad.stdout, `args=${JSON.stringify(args)}`).toBe("");
      expect(bad.requests, `args=${JSON.stringify(args)}`).toHaveLength(0);
      expect(bad.spawns, `args=${JSON.stringify(args)}`).toHaveLength(0);
    }, Promise.resolve());

    // Single-escape ANSI bytes in unknown option errors without double slashes.
    const ansiFlag = await fixture.runCli({
      args: ["--magpie-plan", "--bad\x1b[31mred"],
      ollamaUnavailable: true,
    });
    expect(ansiFlag.code).not.toBe(0);
    expect(ansiFlag.stdout).toBe("");
    expect(ansiFlag.stderr).not.toContain("\x1b[31m");
    expect(ansiFlag.stderr).toContain("\\x1b[31m");
    expect(ansiFlag.stderr).not.toContain("\\\\x1b[31m");

    // Ordinary bird help and non-leading `-- --magpie-plan` stay on runBird.
    const ordinaryHelp = await fixture.runCli({
      args: ["--help"],
      ollamaUnavailable: true,
    });
    expect(ordinaryHelp.code).toBe(0);
    expect(ordinaryHelp.stdout).toContain("MAGPIE_HOME");
    expect(ordinaryHelp.stdout).not.toContain("--baseline-run");
    expect(ordinaryHelp.requests).toHaveLength(0);

    const ordinaryPrompt = await fixture.runCli({
      args: [
        "--no-session",
        "--mode",
        "json",
        "--print",
        "--",
        "--magpie-plan",
      ],
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("ORDINARY_OK")]),
      },
    });
    expect(ordinaryPrompt.code, ordinaryPrompt.stderr).toBe(0);
    expect(ordinaryPrompt.chatRequests).toHaveLength(1);
    expect(ordinaryPrompt.stdout).toContain("ORDINARY_OK");
  }, 30_000);

  it("runs piped full depth, preserves recommended B across dismissal and resume, drafts, and enforces offline approval and double-decision rules", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_explore_date",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(_buildFullExplorationJson()),
        ]),
      },
    });
    await _seedDatesProject(fixture.project);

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
            _buildDraftJson({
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
    expect(await _sha256File(draftPath)).toBe(draftPayload.draftSha256);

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

  it("supports standard depth with zero questions, literal flag-like goal after --, and offline decline", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_std_read",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(_buildStandardZeroQuestionsJson()),
          createTextReplyStep(
            _buildDraftJson({ goal: "--approve", useDatesCheck: false }),
          ),
        ]),
      },
    });
    await _seedDatesProject(fixture.project);

    const created = await fixture.runCli({
      args: ["--magpie-plan", "--depth", "standard", "--", "--approve"],
    });
    expect(created.timedOut).toBe(false);
    expect(created.code, created.stderr).toBe(0);
    const payload = JSON.parse(created.stdout) as StandardDraftCliPayload;
    expect(payload.state).toBe("pending");
    expect(payload.receipt).toBeUndefined();
    expect(payload.review.goal).toBe("--approve");
    expect(payload.review.depth).toBe("standard");
    expect(payload.review.selectedApproach).toBeUndefined();

    // Both stages ran in one planning RPC child (wrapper spawned 1 child).
    const planChildSpawns = created.spawns.filter((record) => {
      return (
        record.role === "wrapper" && record.args.includes("--magpie-plan-rpc")
      );
    });
    expect(planChildSpawns).toHaveLength(1);

    const declined = await fixture.runCli({
      args: ["--magpie-plan", "--resume", payload.runId, "--decline"],
      ollamaUnavailable: true,
    });
    expect(declined.timedOut).toBe(false);
    expect(declined.code, declined.stderr).toBe(0);
    expect(declined.requests).toHaveLength(0);
    expect(
      declined.spawns.filter((record) => {
        return record.command !== "git";
      }),
    ).toHaveLength(0);
    const declinedPayload = JSON.parse(declined.stdout) as {
      state: string;
      receipt?: unknown;
    };
    expect(declinedPayload.state).toBe("declined");
    expect(declinedPayload.receipt).toBeUndefined();

    const decisionBytes = await readFile(
      join(fixture.birdHome, "plans", payload.runId, "decision.json"),
      "utf8",
    );
    expect(JSON.parse(decisionBytes)).toMatchObject({
      decision: "declined",
      draftSha256: payload.draftSha256,
      source: "flag",
    });
  }, 60_000);

  it("rejects forged model approval during drafting, retries only drafting on resume, and rejects workspace drift before flag approval", async () => {
    const forgedDraft = JSON.stringify({
      version: 1,
      approved: true,
      spec: {
        goal: "Reject impossible dates",
        criteria: [{ id: "C1", statement: "Reject Feb 30." }],
        exclusions: ["No timezone parsing."],
      },
      plan: {
        tasks: [
          {
            id: "T1",
            action: "Validate dates.",
            files: ["src/date.ts"],
            links: [
              {
                criterionId: "C1",
                manual: { steps: "Test Feb 30.", expected: "Invalid." },
              },
            ],
          },
        ],
      },
    });
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_forged_read",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(_buildStandardZeroQuestionsJson()),
          createTextReplyStep(forgedDraft),
        ]),
      },
    });
    await _seedDatesProject(fixture.project);

    const failedDraft = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--depth",
        "standard",
        "--goal",
        "Reject impossible dates",
      ],
    });
    expect(failedDraft.timedOut).toBe(false);
    expect(failedDraft.code).not.toBe(0);
    expect(failedDraft.stdout).toBe("");
    const resumeMatch = /--resume ([0-9a-f]{32})/.exec(failedDraft.stderr);
    expect(resumeMatch).not.toBeNull();
    const runId = resumeMatch?.[1] ?? "";

    // Resume retries only Stage 2 drafting (1 chat call, no re-exploration).
    const retried = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId],
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep(
            _buildDraftJson({
              goal: "Reject impossible dates",
              useDatesCheck: false,
            }),
          ),
        ]),
      },
    });
    expect(retried.timedOut).toBe(false);
    expect(retried.code, retried.stderr).toBe(0);
    expect(retried.chatRequests).toHaveLength(1);
    const pendingPayload = JSON.parse(retried.stdout) as {
      state: string;
      draftSha256: string;
    };
    expect(pendingPayload.state).toBe("pending");

    // Mutate workspace before flag approval so approval fails cleanly.
    await writeFile(
      join(fixture.project, "src", "date.ts"),
      "return 'changed'\n",
      "utf8",
    );
    const driftedApprove = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--resume",
        runId,
        "--approve",
        pendingPayload.draftSha256,
      ],
      ollamaUnavailable: true,
    });
    expect(driftedApprove.code).not.toBe(0);
    expect(driftedApprove.stdout).toBe("");
    expect(driftedApprove.stderr).toContain("--magpie-plan");
    expect(driftedApprove.stderr).not.toContain("Resume saved progress");
    expect(driftedApprove.requests).toHaveLength(0);

    const statusAfterDrift = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId, "--status"],
      ollamaUnavailable: true,
    });
    expect(statusAfterDrift.code).toBe(0);
    expect(JSON.parse(statusAfterDrift.stdout)).toMatchObject({
      state: "pending",
      draftSha256: pendingPayload.draftSha256,
    });
    expect(JSON.parse(statusAfterDrift.stdout).receipt).toBeUndefined();

    // Restarting with a new run succeeds with a distinct ID.
    const restarted = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--depth",
        "standard",
        "--goal",
        "Restart after drift",
      ],
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_restart_read",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(
            JSON.stringify({
              version: 1,
              findings: [
                {
                  observation: "Updated date.ts returns changed.",
                  path: "src/date.ts",
                  line: 1,
                  excerpt: "return 'changed'",
                },
              ],
              questions: [],
            }),
          ),
          createTextReplyStep(
            _buildDraftJson({
              goal: "Restart after drift",
              useDatesCheck: false,
            }),
          ),
        ]),
      },
    });
    expect(restarted.code, restarted.stderr).toBe(0);
    const restartedPayload = JSON.parse(restarted.stdout) as {
      runId: string;
      state: string;
    };
    expect(restartedPayload.state).toBe("pending");
    expect(restartedPayload.runId).not.toBe(runId);
  }, 60_000);

  it("escapes ANSI and bidi sequences in option text and filenames on stderr and consumes real M5 baseline history", async () => {
    const bidiFilename = "src/date\u202ename.ts";
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("OK")]),
      },
    });
    await _seedDatesProject(fixture.project);
    await writeFile(
      join(fixture.project, bidiFilename),
      "return null\n",
      "utf8",
    );

    // Create one real M5 baseline run first.
    const m5Run = await fixture.runCli({
      args: ["--no-session", "-p", "OK", "--magpie-checks", PASSING_CHECK_JSON],
    });
    expect(m5Run.code, m5Run.stderr).toBe(0);
    const guardDirs = await listGuardRunDirectories(fixture.birdHome);
    expect(guardDirs).toHaveLength(1);
    const sourceId = basename(guardDirs[0] ?? "").slice("run-".length);

    const planCli = await fixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        "Inspect tricky text",
        "--magpie-checks",
        PASSING_CHECK_JSON,
        "--baseline-run",
        sourceId,
      ],
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_bidi_read",
              path: bidiFilename,
            }),
          ),
          createTextReplyStep(
            _buildFullExplorationJson({
              path: bidiFilename,
              optionBLabel: "Use \x1b[31mred\x1b[0m and \u202ebidi",
              optionBConsequences: "Avoids \x1b[32mraw escapes\x1b[0m.",
              reason: "Escaped \u202ereason.",
              changeCondition: "Escaped \x1b[33mchange\x1b[0m.",
            }),
          ),
        ]),
      },
    });
    expect(planCli.timedOut).toBe(false);
    expect(planCli.code, planCli.stderr).toBe(0);

    // Stderr must escape ANSI and bidi completely.
    expect(planCli.stderr).not.toContain("\x1b[31m");
    expect(planCli.stderr).not.toContain("\x1b[32m");
    expect(planCli.stderr).not.toContain("\x1b[33m");
    expect(planCli.stderr).not.toContain("\u202e");
    expect(planCli.stderr).toContain("\\x1b[31m");
    expect(planCli.stderr).toContain("\\u202e");

    // Historical M5 baseline appears in both JSON and stderr.
    const payload = JSON.parse(planCli.stdout) as {
      state: string;
      review: {
        baseline: {
          status: string;
          sourceId: string;
          rows: Array<{ id: string; exitCode: number }>;
        };
      };
    };
    expect(payload.state).toBe("questions");
    expect(payload.review.baseline.status).toBe("historical");
    expect(payload.review.baseline.sourceId).toBe(sourceId);
    expect(payload.review.baseline.rows).toMatchObject([
      { id: "dates", exitCode: 0 },
    ]);
    expect(planCli.stderr).toContain(sourceId);
    expect(planCli.stderr).not.toContain(
      "No baseline supplied. Checks unverified.",
    );

    // Invalidating pinned baseline must not suggest misleading `--resume`.
    const runId = (JSON.parse(planCli.stdout) as { runId: string }).runId;
    await writeFile(
      join(fixture.birdHome, "guards", `run-${sourceId}`, "ledger.jsonl"),
      "corrupted\n",
      "utf8",
    );
    const brokenBaseline = await fixture.runCli({
      args: ["--magpie-plan", "--resume", runId, "--answers", '{"Q1":"B"}'],
      ollamaUnavailable: true,
    });
    expect(brokenBaseline.code).not.toBe(0);
    expect(brokenBaseline.stdout).toBe("");
    expect(brokenBaseline.stderr).not.toContain("Resume saved progress");
    expect(brokenBaseline.stderr).toContain("Start a new planning run");
  }, 60_000);

  it("aborts cleanly without persisting or emitting stdout when AbortSignal fires during offline status or answer scan", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_abort_read",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(_buildFullExplorationJson()),
        ]),
      },
    });
    await _seedDatesProject(fixture.project);

    const exploreCli = await fixture.runCli({
      args: ["--magpie-plan", "--goal", "Reject impossible dates"],
    });
    expect(exploreCli.code, exploreCli.stderr).toBe(0);
    const { runId } = JSON.parse(exploreCli.stdout) as { runId: string };

    // Abort mid-read during `--status`: nonzero exit and empty stdout.
    const statusController = new AbortController();
    const statusAbortTimer = setTimeout(() => {
      statusController.abort();
    }, 0);
    const statusAborted = await _captureDirectRunPlanning({
      argv: ["--resume", runId, "--status", "--non-interactive"],
      entry: MAGPIE_MAIN_PATH,
      cwd: fixture.project,
      home: fixture.birdHome,
      version: "0.1.0",
      signal: statusController.signal,
    });
    clearTimeout(statusAbortTimer);
    expect(statusAborted.code).toBe(1);
    expect(statusAborted.stdout).toBe("");
    expect(statusAborted.stderr).toContain("interrupted");

    // Abort mid-scan during `--answers`: nonzero exit, empty stdout, no write.
    const answersController = new AbortController();
    const answersAbortTimer = setTimeout(() => {
      answersController.abort();
    }, 0);
    const answersAborted = await _captureDirectRunPlanning({
      argv: [
        "--resume",
        runId,
        "--answers",
        '{"Q1":"dismiss"}',
        "--non-interactive",
      ],
      entry: MAGPIE_MAIN_PATH,
      cwd: fixture.project,
      home: fixture.birdHome,
      version: "0.1.0",
      signal: answersController.signal,
    });
    clearTimeout(answersAbortTimer);
    expect(answersAborted.code).toBe(1);
    expect(answersAborted.stdout).toBe("");
    expect(answersAborted.stderr).toContain("interrupted");

    // Verify `progress.json` still has zero persisted answers after abort.
    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });
    const untouched = await readPlan({ scope, id: runId });
    expect(untouched.state).toBe("questions");
    expect(untouched.progress.resolutions).toEqual([]);

    // Abort right before stdout emission (deterministically on stderr review).
    const preStdoutController = new AbortController();
    const stdoutWrites: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
      chunk: string | Uint8Array,
    ): boolean => {
      stdoutWrites.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return true;
    }) as typeof process.stdout.write);
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((() => {
        preStdoutController.abort();
        return true;
      }) as typeof process.stderr.write);
    let preStdoutCode = 0;
    try {
      preStdoutCode = await runPlanning({
        argv: ["--resume", runId, "--status", "--non-interactive"],
        entry: MAGPIE_MAIN_PATH,
        cwd: fixture.project,
        home: fixture.birdHome,
        version: "0.1.0",
        signal: preStdoutController.signal,
      });
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    expect(preStdoutCode).toBe(1);
    expect(stdoutWrites.join("")).toBe("");

    // Pre-aborted signal on `--help` also returns nonzero with empty stdout.
    const preAbortedController = new AbortController();
    preAbortedController.abort();
    const preAbortedHelp = await _captureDirectRunPlanning({
      argv: ["--help"],
      entry: MAGPIE_MAIN_PATH,
      cwd: fixture.project,
      home: fixture.birdHome,
      version: "0.1.0",
      signal: preAbortedController.signal,
    });
    expect(preAbortedHelp.code).toBe(1);
    expect(preAbortedHelp.stdout).toBe("");

    // Interruption after the approval commit point (right before stdout emit):
    // exits nonzero with empty stdout, reports durable approval, and directs to --status.
    const draftFixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "read_post_1",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(_buildStandardZeroQuestionsJson()),
          createTextReplyStep(
            _buildDraftJson({
              goal: "Reject impossible dates",
              useDatesCheck: false,
            }),
          ),
        ]),
      },
    });
    await _seedDatesProject(draftFixture.project);
    const pendingCli = await draftFixture.runCli({
      args: [
        "--magpie-plan",
        "--goal",
        "Reject impossible dates",
        "--depth",
        "standard",
      ],
    });
    expect(pendingCli.code, pendingCli.stderr).toBe(0);
    const pendingPayload = JSON.parse(pendingCli.stdout) as {
      runId: string;
      draftSha256: string;
    };

    const postCommitController = new AbortController();
    const postStdoutChunks: string[] = [];
    const postStderrChunks: string[] = [];
    const postStdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(((chunk: string | Uint8Array): boolean => {
        postStdoutChunks.push(
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8"),
        );
        return true;
      }) as typeof process.stdout.write);
    const postStderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(((chunk: string | Uint8Array): boolean => {
        const text =
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8");
        postStderrChunks.push(text);
        if (text.includes("Approved spec and plan")) {
          postCommitController.abort();
        }
        return true;
      }) as typeof process.stderr.write);
    let postCommitExitCode = 0;
    try {
      postCommitExitCode = await runPlanning({
        argv: [
          "--resume",
          pendingPayload.runId,
          "--approve",
          pendingPayload.draftSha256,
          "--non-interactive",
        ],
        entry: MAGPIE_MAIN_PATH,
        cwd: draftFixture.project,
        home: draftFixture.birdHome,
        version: "0.1.0",
        signal: postCommitController.signal,
      });
    } finally {
      postStdoutSpy.mockRestore();
      postStderrSpy.mockRestore();
    }
    expect(postCommitExitCode).toBe(1);
    expect(postStdoutChunks.join("")).toBe("");
    const postStderr = postStderrChunks.join("");
    expect(postStderr).toContain("approval");
    expect(postStderr).toContain("durable");
    expect(postStderr).toContain(`--resume ${pendingPayload.runId} --status`);

    const statusAfterPostCommit = await draftFixture.runCli({
      args: ["--magpie-plan", "--resume", pendingPayload.runId, "--status"],
    });
    expect(statusAfterPostCommit.code, statusAfterPostCommit.stderr).toBe(0);
    const statusJson = JSON.parse(statusAfterPostCommit.stdout) as {
      state: string;
      receipt?: { draftSha256: string };
    };
    expect(statusJson.state).toBe("approved");
    expect(statusJson.receipt?.draftSha256).toBe(pendingPayload.draftSha256);
  }, 60_000);
});
