import { writeFile } from "node:fs/promises";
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
import { runPlanning } from "../runPlanning/runPlanning.ts";
import { readPlan } from "../store/storeHelpers.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  PASSING_CHECK_JSON,
  buildDraftJson,
  buildFullExplorationJson,
  buildStandardZeroQuestionsJson,
  captureDirectRunPlanning,
  cliPlanningFixtures,
  seedDatesProject,
} from "./cliPlanningTestHelpers.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTrackedFixtures(cliPlanningFixtures);
});

describe("magpie --magpie-plan escaping, baseline, and abort integration", () => {
  it("escapes ANSI and bidi sequences in option text and filenames on stderr and consumes real M5 baseline history", async () => {
    const bidiFilename = "src/date\u202ename.ts";
    const fixture = await createTrackedFixture({
      tracked: cliPlanningFixtures,
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("OK")]),
      },
    });
    await seedDatesProject(fixture.project);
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
            buildFullExplorationJson({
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
      tracked: cliPlanningFixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "call_abort_read",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(buildFullExplorationJson()),
        ]),
      },
    });
    await seedDatesProject(fixture.project);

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
    const statusAborted = await captureDirectRunPlanning({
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
    const answersAborted = await captureDirectRunPlanning({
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
    const preAbortedHelp = await captureDirectRunPlanning({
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
      tracked: cliPlanningFixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({
              id: "read_post_1",
              path: "src/date.ts",
            }),
          ),
          createTextReplyStep(buildStandardZeroQuestionsJson()),
          createTextReplyStep(
            buildDraftJson({
              goal: "Reject impossible dates",
              useDatesCheck: false,
            }),
          ),
        ]),
      },
    });
    await seedDatesProject(draftFixture.project);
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
