import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createGuardSseTurn,
  createTextReplyStep,
  createToolCallStep,
  makeBashToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../../guards/__tests__/cliGuardsHelpers.ts";
import type { BuildConversation } from "../../conversation/buildConversation.types.ts";
import {
  FIX_DATE_CALL,
  trackedFixtures,
  withBuild,
} from "./runStepIntegrationTestHelpers.ts";
import { DATES_CHECK, getStop } from "./runStepTestHelpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await closeTrackedFixtures(trackedFixtures);
});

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
    await withBuild({
      chatSteps: [
        claim,
        claim,
        claim,
        createToolCallStep(FIX_DATE_CALL),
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
    await withBuild({
      chatSteps: [
        createToolCallStep(FIX_DATE_CALL),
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
    await withBuild({
      test: async ({ fixture, context, conversation, run }) => {
        const stop = await getStop(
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
    await withBuild({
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
        const stop = await getStop(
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
    await withBuild({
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

        const stop = await getStop(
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
    await withBuild({
      test: async ({ context, run }) => {
        const stop = await getStop(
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
      await withBuild({
        test: async ({ fixture, context, conversation, run }) => {
          await run({ kind: "measurement", checks });
          const { savedTree } = context.getBuild().record;
          const stop = await getStop(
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
    await withBuild({
      chatSteps: [
        createTextReplyStep("Done."),
        createToolCallStep(FIX_DATE_CALL),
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
