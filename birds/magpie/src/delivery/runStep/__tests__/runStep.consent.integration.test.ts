import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeControlledCancelCheckCommand } from "../../../guards/__tests__/cliEvidenceRpcAbortHelpers.ts";
import { waitForFileExists } from "../../../guards/__tests__/cliEvidenceHelpers.ts";
import {
  closeTrackedFixtures,
  createTextReplyStep,
  createToolCallStep,
  makeBashToolCallFromOptions,
} from "../../../guards/__tests__/cliGuardsHelpers.ts";
import { findLiveProcessesByArgMarker } from "../../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { AskConsent } from "../../conversation/buildConversation.types.ts";
import { DATES_CHECK, getStop } from "./runStepTestHelpers.ts";
import {
  trackedFixtures,
  FIX_DATE_CALL,
  withBuild,
} from "./runStepIntegrationTestHelpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await closeTrackedFixtures(trackedFixtures);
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
    await withBuild({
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
    await withBuild({
      chatSteps: [
        createToolCallStep(FIX_DATE_CALL),
        createTextReplyStep("Fixed."),
      ],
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
    await withBuild({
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

        expect((await getStop(pendingResult)).reason).toContain("cancelled");
        expect(liveAtSave).toEqual([]);
        expect(context.getBuild().record).toMatchObject({
          isTreeSaved: true,
          steps: [{ outcome: "stopped" }],
        });
      },
    });
  }, 60_000);
});
