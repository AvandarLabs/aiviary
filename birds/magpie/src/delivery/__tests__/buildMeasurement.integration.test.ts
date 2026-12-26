import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeControlledCancelCheckCommand } from "../../guards/__tests__/cliEvidenceRpcAbortHelpers.ts";
import { waitForFileExists } from "../../guards/__tests__/cliEvidenceHelpers.ts";
import {
  closeTrackedFixtures,
  createTextReplyStep,
  createScriptedChatHandler,
  createTrackedFixture,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { findLiveProcessesByArgMarker } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import { createPlanningScope } from "../../planning/workspace/workspaceHelpers.ts";
import type {
  CliFixture,
  RpcDriverEvent,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  isAgentSettled,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
  createBuildStep,
  seedBuildFolder,
  writeStepFixture,
} from "../buildChild/__tests__/buildChildTestHelpers.ts";
import type { BuildStatus } from "../buildChild/buildChild.types.ts";
import { buildBuildChildArgvSuffix } from "../buildChild/buildChildArgvHelpers/buildChildArgvHelpers.ts";
import {
  MAGPIE_BUILD_MEASURE_COMMAND,
  MAGPIE_BUILD_STATUS_KEY,
  parseBuildStatusText,
} from "../buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import {
  readStepEvidence,
  type StepEvidence,
} from "../evidence/readStepEvidence.ts";
import type { StepKind } from "../records/delivery.types.ts";

const _fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

const _DATES = { id: "dates", command: "node -e 'process.exit(1)'" };
const _TYPES = { id: "types", command: "node -e 'process.exit(0)'" };

type PromptResult = {
  response: RpcDriverEvent;
  statuses: BuildStatus[];
  errors: RpcDriverEvent[];
};

type BuildChildDriver = {
  scope: WorkspaceScope;
  fixture: CliFixture;
  chat: ReturnType<typeof vi.fn>;
  rpc: RpcSessionDriver;
  prompt: (
    options: Readonly<{
      stepNumber: number;
      kind: StepKind;
      checks: readonly Check[];
      message?: string;
    }>,
  ) => Promise<PromptResult>;
};

/** Writes one step and sends its prompt, the way the parent will. */
async function _sendStep(
  options: Readonly<
    Parameters<BuildChildDriver["prompt"]>[0] & {
      rpc: RpcSessionDriver;
      buildFolder: string;
    }
  >,
): Promise<PromptResult> {
  const { rpc, buildFolder, stepNumber, kind, checks, message } = options;
  await writeStepFixture({
    buildFolder,
    step: createBuildStep({ stepNumber, kind, checks: [...checks] }),
  });
  const fromIndex = rpc.getEvents().length;
  const response = await rpc.sendCommand({
    id: `step-${fromIndex}`,
    type: "prompt",
    message: message ?? `/${MAGPIE_BUILD_MEASURE_COMMAND}`,
  });
  if (message !== undefined) {
    await rpc.waitForEvent({ predicate: isAgentSettled, fromIndex });
  }
  const events = rpc.getEvents().slice(fromIndex);
  return {
    response,
    statuses: events.flatMap((event) => {
      const status =
        event["statusKey"] === MAGPIE_BUILD_STATUS_KEY
          ? parseBuildStatusText(event["statusText"])
          : undefined;
      return status?.phase === "settled" ? [status] : [];
    }),
    errors: events.filter((event) => {
      return event["type"] === "extension_error";
    }),
  };
}

/** Starts a real build child in a disposable project. */
async function _withBuildChild(
  run: (driver: BuildChildDriver) => Promise<void>,
): Promise<void> {
  const chat = vi.fn(
    createScriptedChatHandler([createTextReplyStep("Nothing to change.")]),
  );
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
      await run({
        scope,
        fixture,
        chat,
        rpc,
        prompt: (options) => {
          return _sendStep({ ...options, rpc, buildFolder });
        },
      });
    },
  });
}

/** Returns what the single settled status says about the step's ledger. */
function _getLedgerRef(
  result: Readonly<PromptResult>,
): Pick<Parameters<typeof readStepEvidence>[0], "guardRunId" | "ledgerSha256"> {
  const status = result.statuses[0];
  if (
    status?.phase !== "settled" ||
    status.guardRunId === undefined ||
    status.ledgerSha256 === undefined
  ) {
    throw new Error("The step has no settled status with a ledger.");
  }
  const { guardRunId, ledgerSha256 } = status;
  return { guardRunId, ledgerSha256 };
}

describe("a measurement in the real build child", () => {
  it("runs the checks once without a model request", async () => {
    await _withBuildChild(async ({ scope, chat, prompt }) => {
      const checks = [_DATES, _TYPES];

      const result = await prompt({
        stepNumber: 1,
        kind: "measurement",
        checks,
      });

      expect(result.response).toMatchObject({
        success: true,
        data: { disposition: "handled" },
      });
      expect(result.statuses).toMatchObject([
        { phase: "settled", stepNumber: 1, outcome: "measured" },
      ]);
      expect(result.errors).toEqual([]);
      expect(chat).not.toHaveBeenCalled();
      const evidence = await readStepEvidence({
        scope,
        checks,
        ..._getLedgerRef(result),
      });
      expect(evidence.rows).toEqual([
        { id: "dates", exitCode: 1 },
        { id: "types", exitCode: 0 },
      ]);
      expect(evidence).toMatchObject({
        verdict: "unverified",
        repairs: 0,
        isComplete: true,
        isTreeStable: true,
        isCurrent: true,
      });
    });
  }, 60_000);

  it("records checks that are refused, missing, or change files", async () => {
    await _withBuildChild(async ({ scope, chat, prompt }) => {
      const measure = async (
        stepNumber: number,
        command: string,
      ): Promise<StepEvidence> => {
        const checks = [{ id: "odd", command }, _TYPES];
        const result = await prompt({
          stepNumber,
          kind: "measurement",
          checks,
        });
        expect(result.statuses).toMatchObject([{ outcome: "measured" }]);
        return readStepEvidence({
          scope,
          checks,
          ..._getLedgerRef(result),
        });
      };

      expect(await measure(1, "git push")).toMatchObject({
        rows: [{ id: "odd", failureKind: "denied" }],
        isComplete: false,
        isTreeStable: true,
        isCurrent: true,
      });
      expect(await measure(2, "magpie-test-missing-tool")).toMatchObject({
        rows: [
          { id: "odd", exitCode: 127 },
          { id: "types", exitCode: 0 },
        ],
        isComplete: true,
        isCurrent: true,
      });
      const makeFile = `node -e 'require("node:fs").writeFileSync("made.txt", "x")'`;
      expect(await measure(3, makeFile)).toMatchObject({
        rows: [{ id: "odd", exitCode: 0 }],
        isComplete: false,
        isTreeStable: false,
        isCurrent: true,
      });
      expect(chat).not.toHaveBeenCalled();
    });
  }, 60_000);

  it("refuses the other kind of step and still builds afterwards", async () => {
    await _withBuildChild(async ({ chat, prompt }) => {
      const message = "Build the next task.";
      const refusedPrompt = await prompt({
        stepNumber: 1,
        kind: "measurement",
        checks: [_DATES],
        message,
      });
      const refusedCommand = await prompt({
        stepNumber: 1,
        kind: "model",
        checks: [_DATES],
      });

      expect(refusedPrompt.statuses).toEqual([]);
      expect(refusedCommand.statuses).toEqual([]);
      expect(refusedCommand.errors).toMatchObject([
        { event: "command", error: expect.stringMatching(/model step/) },
      ]);
      expect(chat).not.toHaveBeenCalled();

      await prompt({ stepNumber: 1, kind: "measurement", checks: [] });
      await prompt({ stepNumber: 2, kind: "model", checks: [], message });
      expect(chat).toHaveBeenCalledTimes(1);
    });
  }, 60_000);

  it("stops the check and its processes on an abort", async () => {
    await _withBuildChild(async ({ scope, fixture, chat, rpc, prompt }) => {
      const holdFile = join(fixture.root, "hold");
      const startedFile = join(fixture.root, "started");
      const delayedFile = join(fixture.root, "delayed");
      await writeFile(holdFile, "HOLD\n");
      const checks = [
        {
          id: "slow",
          command: makeControlledCancelCheckCommand({
            holdFile,
            startedFile,
            delayedFile,
          }),
        },
      ];

      const pendingResult = prompt({
        stepNumber: 1,
        kind: "measurement",
        checks,
      });
      await waitForFileExists({ filePath: startedFile });
      expect(await findLiveProcessesByArgMarker(startedFile)).not.toEqual([]);
      await rpc.sendCommand({ id: "abort", type: "abort" });
      const result = await pendingResult;

      expect(result.statuses).toMatchObject([
        { outcome: "stopped", reason: "The run was aborted." },
      ]);
      const evidence = await readStepEvidence({
        scope,
        checks,
        ..._getLedgerRef(result),
      });
      expect(evidence.rows).toEqual([{ id: "slow", failureKind: "aborted" }]);
      expect(evidence.isComplete).toBe(false);
      await vi.waitFor(async () => {
        expect(await findLiveProcessesByArgMarker(startedFile)).toEqual([]);
      });
      await expect(stat(delayedFile)).rejects.toMatchObject({ code: "ENOENT" });
      expect(chat).not.toHaveBeenCalled();
    });
  }, 60_000);
});
