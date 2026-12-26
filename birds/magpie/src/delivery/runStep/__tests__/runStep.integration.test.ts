import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeControlledCancelCheckCommand } from "../../../guards/__tests__/cliEvidenceRpcAbortHelpers.ts";
import { waitForFileExists } from "../../../guards/__tests__/cliEvidenceHelpers.ts";
import {
  closeTrackedFixtures,
  createGuardSseTurn,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  makeBashToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../../guards/__tests__/cliGuardsHelpers.ts";
import {
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { findLiveProcessesByArgMarker } from "../../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import { buildConversationPreloadHref } from "../../../planning/__tests__/planningConversationIntegrationHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { MAGPIE_MAIN_PATH } from "../../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type { CliFixture } from "../../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type {
  AskConsent,
  BuildConversation,
} from "../../conversation/buildConversation.types.ts";
import { openBuildConversation } from "../../conversation/openBuildConversation.ts";
import { BuildStopError } from "../buildStopError.ts";
import { runStep } from "../runStep.ts";
import type {
  DeliveryContext,
  RunStepOptions,
  StepResult,
} from "../runStep.types.ts";
import { DATES_CHECK, createDeliveryContext } from "./runStepTestHelpers.ts";

type BuildHarness = {
  fixture: CliFixture;
  chat: ReturnType<typeof vi.fn>;
  context: DeliveryContext;
  conversation: BuildConversation;
  run: (request: Partial<RunStepOptions>) => Promise<StepResult>;
};

type WithBuildOptions = {
  chatSteps?: Parameters<typeof createScriptedChatHandler>[0];
  askConsent?: AskConsent;
  signal?: AbortSignal;
  isGitRepo?: boolean;
  test: (harness: BuildHarness) => Promise<void>;
};

const _fixtures: CliFixture[] = [];

const _FIX_DATE = makeWriteToolCallFromOptions({
  id: "call_fix",
  path: "src/date.ts",
  content: "fixed\n",
});

afterEach(async () => {
  vi.useRealTimers();
  await closeTrackedFixtures(_fixtures);
});

/** Creates a disposable project with one source file. */
async function _seedProject(
  options: Readonly<{ fixture: CliFixture; isGitRepo: boolean }>,
): Promise<void> {
  const { fixture, isGitRepo } = options;
  const { project } = fixture;
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n");
  if (isGitRepo) {
    await initCheckpointGitRepo(project);
    await runCheckpointGit({
      repositoryDirectory: project,
      args: ["add", "."],
    });
    await runCheckpointGit({
      repositoryDirectory: project,
      args: ["commit", "-m", "source"],
    });
  }
}

/** Runs `test` with a real build child, then requires that it is gone. */
async function _withBuild(options: Readonly<WithBuildOptions>): Promise<void> {
  const { chatSteps = [], askConsent, signal, isGitRepo = false } = options;
  const chat = vi.fn(createScriptedChatHandler(chatSteps));
  const fixture = await createTrackedFixture({
    tracked: _fixtures,
    handlers: { chat },
  });
  await _seedProject({ fixture, isGitRepo });
  const scope = await createPlanningScope({
    cwd: fixture.project,
    home: fixture.birdHome,
    create: true,
  });
  const env = {
    PATH: process.env["PATH"],
    HOME: fixture.home,
    USERPROFILE: fixture.home,
  };
  const context = await createDeliveryContext({
    scope,
    entry: MAGPIE_MAIN_PATH,
    signal,
    env,
    askConsent,
  });
  const preloadHref = await buildConversationPreloadHref({
    fixture,
    logName: "build-spawns.jsonl",
  });
  const conversation = await openBuildConversation({
    entry: context.entry,
    scope,
    buildId: context.getBuild().record.buildId,
    askConsent: context.askConsent,
    onProgress: () => {
      return undefined;
    },
    signal: context.signal,
    env,
    spawnProcess: (command, args, spawnOptions) => {
      return spawn(command, ["--import", preloadHref, ...args], spawnOptions);
    },
  });
  try {
    await options.test({
      fixture,
      chat,
      context,
      conversation,
      run: (request) => {
        return runStep({
          context,
          conversation,
          label: "T2",
          kind: "model",
          checks: [DATES_CHECK],
          message: request.kind === "measurement" ? undefined : "Build T2.",
          ...request,
        });
      },
    });
  } finally {
    await conversation.close().catch(() => {
      return undefined;
    });
  }
  expect(await findLiveProcessesByArgMarker(conversation.nonce)).toEqual([]);
}

/** Returns the stop of a step that must end the build. */
async function _getStop(
  pendingResult: Promise<StepResult>,
): Promise<BuildStopError["stop"]> {
  const error = await pendingResult.then(
    () => {
      return undefined;
    },
    (cause: unknown) => {
      return cause;
    },
  );
  if (!(error instanceof BuildStopError)) {
    throw new Error("The step did not stop the build.", { cause: error });
  }
  return error.stop;
}

/** Wraps a conversation so that something happens right after each step. */
function _withInterference(
  options: Readonly<{
    conversation: BuildConversation;
    interfere: (guardRunId: string) => Promise<void>;
  }>,
): BuildConversation {
  const { conversation, interfere } = options;
  return {
    ...conversation,
    sendStep: async (step) => {
      const status = await conversation.sendStep(step);
      await interfere(status.guardRunId ?? "");
      return status;
    },
  };
}

describe("runStep with a real build child", () => {
  it("fails a false claim after two repairs, then verifies a fix", async () => {
    const claim = createTextReplyStep("All checks pass. The task is done.");
    await _withBuild({
      chatSteps: [
        claim,
        claim,
        claim,
        createToolCallStep(_FIX_DATE),
        createTextReplyStep("Fixed."),
      ],
      test: async ({ chat, context, run }) => {
        const failed = await run({ label: "T1" });

        expect(failed.step).toMatchObject({
          stepNumber: 1,
          outcome: "failed",
          repairs: 2,
          startRows: [{ id: "dates", exitCode: 1 }],
          rows: [{ id: "dates", exitCode: 1 }],
          changes: [],
        });
        expect(chat).toHaveBeenCalledTimes(3);

        const fixed = await run({ requiresFailing: "dates" });
        expect(fixed.step).toMatchObject({
          stepNumber: 2,
          outcome: "verified",
          rows: [{ id: "dates", exitCode: 0 }],
          changes: [{ path: "src/date.ts", change: "changed" }],
        });
        expect(fixed.evidence?.isCurrent).toBe(true);

        const passing = await run({ requiresFailing: "dates", label: "R1F1" });
        expect(passing.step.outcome).toBe("not-reproduced");
        expect(passing.reason).toMatch(/dates did not fail/);
        expect(chat).toHaveBeenCalledTimes(5);
        expect(context.getBuild().record.steps).toHaveLength(3);
      },
    });
  }, 90_000);

  it("accepts steps without checks only from the parent's scans", async () => {
    await _withBuild({
      chatSteps: [
        createToolCallStep(_FIX_DATE),
        createTextReplyStep("Done."),
        createTextReplyStep("Nothing to do."),
      ],
      test: async ({ run }) => {
        const written = await run({ checks: [] });
        expect(written.step).toMatchObject({
          outcome: "omitted",
          changes: [{ path: "src/date.ts", change: "changed" }],
        });
        expect((await run({ checks: [] })).step).toMatchObject({
          outcome: "omitted",
          changes: [],
        });
        const measured = await run({ kind: "measurement", checks: [] });
        expect(measured.step.outcome).toBe("measured");
      },
    });
  }, 60_000);

  it("stops when the ledger is changed after the step", async () => {
    await _withBuild({
      test: async ({ fixture, context, conversation, run }) => {
        const stop = await _getStop(
          run({
            kind: "measurement",
            conversation: _withInterference({
              conversation,
              interfere: async (guardRunId) => {
                const ledgerPath = join(
                  fixture.birdHome,
                  "guards",
                  `run-${guardRunId}`,
                  "ledger.jsonl",
                );
                const ledger = await readFile(ledgerPath, "utf8");
                expect(ledger).toContain('"exitCode":1');
                await writeFile(
                  ledgerPath,
                  ledger.replace('"exitCode":1', '"exitCode":0'),
                );
              },
            }),
          }),
        );

        expect(stop.reason).toContain("ledger was changed");
        expect(context.getBuild().record.steps).toMatchObject([
          { outcome: "stopped", rows: [] },
        ]);
      },
    });
  }, 60_000);

  it("stops when a check's script makes a commit", async () => {
    await _withBuild({
      isGitRepo: true,
      test: async ({ fixture, run }) => {
        const scriptPath = join(fixture.root, "commit.cjs");
        const gitArguments = [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "moved",
        ];
        await writeFile(
          scriptPath,
          `require("node:child_process").execFileSync("git", ${JSON.stringify(gitArguments)});\n`,
        );
        const stop = await _getStop(
          run({
            kind: "measurement",
            checks: [{ id: "commits", command: `node '${scriptPath}'` }],
          }),
        );

        expect(stop).toMatchObject({
          stage: "T2",
          reason: "Git HEAD changed during T2.",
        });
      },
    });
  }, 60_000);

  it("accepts a file that came and went, but not one that appeared", async () => {
    const scratchCheck = {
      id: "clean",
      command: `node -e 'process.exit(require("node:fs").existsSync("scratch.txt") ? 1 : 0)'`,
    };
    const deleteCommand = `node -e 'require("node:fs").unlinkSync("scratch.txt")'`;
    await _withBuild({
      chatSteps: [
        createToolCallStep(
          makeWriteToolCallFromOptions({
            id: "call_scratch",
            path: "scratch.txt",
            content: "notes\n",
          }),
        ),
        createTextReplyStep("Done."),
        createToolCallStep(
          makeBashToolCallFromOptions({
            id: "call_delete",
            command: deleteCommand,
          }),
        ),
        createTextReplyStep("Cleaned up."),
      ],
      test: async ({ fixture, conversation, run }) => {
        const result = await run({ checks: [scratchCheck] });
        expect(result.step).toMatchObject({
          outcome: "verified",
          repairs: 1,
          changes: [],
        });

        const stop = await _getStop(
          run({
            kind: "measurement",
            checks: [scratchCheck],
            conversation: _withInterference({
              conversation,
              interfere: async () => {
                await writeFile(join(fixture.project, "late.txt"), "late\n");
              },
            }),
          }),
        );
        expect(stop.reason).toMatch(/Files changed after.*late\.txt/);
      },
    });
  }, 90_000);

  it("names the check that changed files", async () => {
    await _withBuild({
      test: async ({ context, run }) => {
        const stop = await _getStop(
          run({
            kind: "measurement",
            checks: [
              {
                id: "writes",
                command: `node -e 'require("node:fs").writeFileSync("made.txt", "x")'`,
              },
            ],
          }),
        );
        expect(stop.reason).toMatch(/Files changed while.*made\.txt/);
        const { savedTree, isTreeSaved } = context.getBuild().record;
        expect(isTreeSaved).toBe(false);
        expect(JSON.stringify(savedTree)).not.toContain("made.txt");
      },
    });
  }, 60_000);
});

describe("files that the build did not change", () => {
  it.each([
    ["with checks", [DATES_CHECK]],
    ["without checks", []],
  ])(
    "keeps a late edit out of a measurement %s",
    async (_label, checks) => {
      await _withBuild({
        test: async ({ fixture, context, conversation, run }) => {
          await run({ kind: "measurement", checks });
          const { savedTree } = context.getBuild().record;
          const stop = await _getStop(
            run({
              kind: "measurement",
              checks,
              conversation: {
                ...conversation,
                sendStep: async (step) => {
                  await writeFile(join(fixture.project, "late.txt"), "late\n");
                  return conversation.sendStep(step);
                },
              },
            }),
          );

          expect(stop.reason).toMatch(/^Files changed.*late\.txt/);
          expect(stop.reason).toMatch(/process that this build left running/);
          expect(context.getBuild().record).toMatchObject({
            savedTree,
            isTreeSaved: false,
          });
        },
      });
    },
    60_000,
  );

  it("gives the real reason when a repair is cut off", async () => {
    await _withBuild({
      chatSteps: [
        createTextReplyStep("Done."),
        createToolCallStep(_FIX_DATE),
        (request) => {
          return createGuardSseTurn({
            body: request.body,
            text: "I will now",
            finishReason: "length",
          });
        },
      ],
      test: async ({ run }) => {
        const result = await run({});

        expect(result.step).toMatchObject({
          outcome: "unverified",
          repairs: 1,
          rows: [{ id: "dates", exitCode: 1 }],
          changes: [{ path: "src/date.ts", change: "changed" }],
        });
        expect(result.reason).toMatch(/output token limit/);
      },
    });
  }, 60_000);
});

describe("consent during a step", () => {
  const _DELETE = createToolCallStep(
    makeBashToolCallFromOptions({ id: "call_rm", command: "rm -rf old" }),
  );

  /** Lets the model delete a folder and returns whether it is still there. */
  const _doesFolderSurvive = async (
    askConsent: AskConsent,
  ): Promise<boolean> => {
    let doesSurvive = true;
    await _withBuild({
      chatSteps: [_DELETE, createTextReplyStep("Done.")],
      askConsent,
      test: async ({ fixture, run }) => {
        const folder = join(fixture.project, "old");
        await mkdir(folder);
        await writeFile(join(folder, "keep.txt"), "stay\n");
        expect((await run({ checks: [] })).step.outcome).toBe("omitted");
        doesSurvive = await stat(folder).then(
          () => {
            return true;
          },
          () => {
            return false;
          },
        );
      },
    });
    return doesSurvive;
  };

  it("runs an approved command and refuses the rest", async () => {
    const questions: string[] = [];
    expect(
      await _doesFolderSurvive(async ({ title, message }) => {
        questions.push(`${title} ${message}`);
        return true;
      }),
    ).toBe(false);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/recursive delete.*project\/old/s);

    expect(
      await _doesFolderSurvive(async () => {
        return false;
      }),
    ).toBe(true);
  }, 90_000);

  it("refuses a command that nobody answers for 60 seconds", async () => {
    let wasWithdrawn = false;
    expect(
      await _doesFolderSurvive(({ signal }) => {
        signal.addEventListener("abort", () => {
          wasWithdrawn = true;
        });
        return new Promise(() => {
          return undefined;
        });
      }),
    ).toBe(true);
    expect(wasWithdrawn).toBe(true);
  }, 120_000);

  it("names a check that was refused after the model's work", async () => {
    const answers = [true, false];
    await _withBuild({
      chatSteps: [createToolCallStep(_FIX_DATE), createTextReplyStep("Fixed.")],
      askConsent: async () => {
        return answers.shift() ?? false;
      },
      test: async ({ fixture, run }) => {
        const marker = join(fixture.root, "outside.txt");
        const result = await run({
          checks: [
            {
              id: "risky",
              command: `touch '${marker}' && ${DATES_CHECK.command}`,
            },
          ],
        });

        expect(result.step).toMatchObject({
          outcome: "unverified",
          rows: [{ id: "risky", failureKind: "denied" }],
        });
        expect(result.evidence?.isCurrent).toBeUndefined();
        expect(result.reason).toMatch(/^Check risky .*denied.*declined/);
        expect(result.reason).not.toMatch(/files changed/i);
      },
    });
  }, 60_000);
});

describe("aborting a step", () => {
  it("saves the files only after the child and its check are gone", async () => {
    const controller = new AbortController();
    await _withBuild({
      signal: controller.signal,
      test: async ({ fixture, context, conversation, run }) => {
        const holdFile = join(fixture.root, "hold");
        const startedFile = join(fixture.root, "started");
        const delayedFile = join(fixture.root, "delayed");
        await writeFile(holdFile, "HOLD\n");
        let liveAtSave: string[] | undefined;
        const command = makeControlledCancelCheckCommand({
          holdFile,
          startedFile,
          delayedFile,
        });
        const pendingResult = run({
          kind: "measurement",
          checks: [{ id: "slow", command }],
          context: {
            ...context,
            save: async (update) => {
              await context.save((record) => {
                return update(record);
              });
              if (context.getBuild().record.steps.length > 0) {
                liveAtSave = [
                  ...(await findLiveProcessesByArgMarker(conversation.nonce)),
                  ...(await findLiveProcessesByArgMarker(startedFile)),
                ];
              }
            },
          },
        });
        pendingResult.catch(() => {
          return undefined;
        });
        await waitForFileExists({ filePath: startedFile });
        controller.abort();

        expect((await _getStop(pendingResult)).reason).toContain("cancelled");
        expect(liveAtSave).toEqual([]);
        expect(context.getBuild().record).toMatchObject({
          isTreeSaved: true,
          steps: [{ outcome: "stopped" }],
        });
      },
    });
  }, 60_000);
});
