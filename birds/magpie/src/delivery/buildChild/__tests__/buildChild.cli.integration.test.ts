import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  makeWriteToolCallFromOptions,
} from "../../../guards/__tests__/cliGuardsHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import type { CliFixture } from "../../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  isAgentSettled,
  withRpcDriver,
} from "../../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import type { BuildStatus } from "../buildChild.types.ts";
import { buildBuildChildArgvSuffix } from "../buildChildArgvHelpers/buildChildArgvHelpers.ts";
import {
  MAGPIE_BUILD_STATUS_KEY,
  parseBuildStatusText,
} from "../buildStatusHelpers/buildStatusHelpers.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
  createBuildStep,
  seedBuildFolder,
  writeStepFixture,
} from "./buildChildTestHelpers.ts";

const _fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Reads the build status inside one RPC event, if it has one. */
function _findBuildStatus(
  event: Readonly<Record<string, unknown>>,
): BuildStatus | undefined {
  return event["statusKey"] === MAGPIE_BUILD_STATUS_KEY
    ? parseBuildStatusText(event["statusText"])
    : undefined;
}

it("ignores a repeated step number and runs the next one in the real child", async () => {
  const answerChat = createScriptedChatHandler([
    createToolCallStep(
      makeWriteToolCallFromOptions({
        id: "call_write",
        path: "src/done.txt",
        content: "done\n",
      }),
    ),
    createTextReplyStep("Task 1 is done."),
    createTextReplyStep("Task 2 needs no change."),
  ]);
  const chat = vi.fn(answerChat);
  const fixture = await createTrackedFixture({
    tracked: _fixtures,
    handlers: { chat },
  });
  await mkdir(join(fixture.project, "src"), { recursive: true });
  await writeFile(join(fixture.project, "src", "date.ts"), "return null\n");
  const scope = await createPlanningScope({
    cwd: fixture.project,
    home: fixture.birdHome,
    create: true,
  });
  const buildFolder = await seedBuildFolder(scope);

  await withRpcDriver({
    fixture,
    extraArgs: buildBuildChildArgvSuffix({
      buildId: BUILD_TEST_ID,
      nonce: BUILD_TEST_NONCE,
    }).slice(2),
    run: async (rpc) => {
      const runStep = async (stepNumber: number): Promise<BuildStatus[]> => {
        const checks =
          stepNumber === 1
            ? [{ id: "done", command: "test -f src/done.txt" }]
            : [];
        await writeStepFixture({
          buildFolder,
          step: createBuildStep({ stepNumber, checks }),
        });
        const fromIndex = rpc.getEvents().length;
        await rpc.sendCommand({
          id: `build-${fromIndex}`,
          type: "prompt",
          message: "Build the next task.",
        });
        await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex });
        return rpc
          .getEvents()
          .slice(fromIndex)
          .flatMap((event) => {
            return _findBuildStatus(event) ?? [];
          });
      };
      const ready = await rpc.waitForEvent({
        predicate: (event) => {
          return _findBuildStatus(event)?.phase === "ready";
        },
      });
      expect(_findBuildStatus(ready)).toMatchObject({ cwd: scope.cwd });

      expect(await runStep(1)).toMatchObject([
        { phase: "snapshot", stepNumber: 1 },
        { phase: "settled", stepNumber: 1, outcome: "verified" },
      ]);
      expect(chat).toHaveBeenCalledTimes(2);
      expect(await runStep(1)).toEqual([]);
      expect(chat).toHaveBeenCalledTimes(2);
      expect(await runStep(2)).toMatchObject([
        { phase: "settled", stepNumber: 2, outcome: "omitted" },
      ]);
    },
  });
}, 60_000);
