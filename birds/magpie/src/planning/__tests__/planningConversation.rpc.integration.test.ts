import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createTrackedFixture,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { startRpcDriver } from "../../runtime/__tests__/cliFixture/startRpcDriver.ts";
import {
  isAgentSettled,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  createVisibleReadTracker,
  verifyFindings,
} from "../citations/citationsHelpers.ts";
import { buildPlanningChildArgvSuffix } from "../readPolicy/readPolicyArgvHelpers.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  PLANNING_CONV_CORRELATION,
  PLANNING_CONV_RUN_ID,
  parsePlanStatusEvent,
  seedPlanningProject,
  waitForRpcDriverExit,
} from "./planningConversationIntegrationHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

describe("planningConversation real RPC driver integration", () => {
  it("exercises ready and monotonic settled statuses via withRpcDriver with controlled paged reads and grounded citations", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolBatchStep([
            makeReadToolCallFromOptions({
              id: "call_read_date",
              path: "src/date.ts",
            }),
            makeReadToolCallFromOptions({
              id: "call_read_paged",
              path: "src/paged.ts",
              offset: 11,
              limit: 2,
            }),
            makeWriteToolCallFromOptions({
              id: "call_blocked_write",
              path: "src/mutated.ts",
              content: "nope\n",
            }),
          ]),
          createTextReplyStep('{"stage":"explore"}'),
          createTextReplyStep('{"stage":"draft"}'),
        ]),
      },
    });
    await seedPlanningProject(fixture.project);
    const canonicalProject = await realpath(fixture.project);
    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });
    const extraArgs = buildPlanningChildArgvSuffix({
      runId: PLANNING_CONV_RUN_ID,
      correlation: PLANNING_CONV_CORRELATION,
    }).slice(2);

    await withRpcDriver({
      fixture,
      extraArgs,
      run: async (rpc) => {
        const readyEvent = await rpc.waitForEvent({
          predicate: (event) => {
            const payload = parsePlanStatusEvent(event);
            return payload?.phase === "ready";
          },
        });
        expect(parsePlanStatusEvent(readyEvent)).toEqual({
          version: 1,
          phase: "ready",
          runId: PLANNING_CONV_RUN_ID,
          correlation: PLANNING_CONV_CORRELATION,
          cwd: canonicalProject,
          promptOrdinal: 0,
        });

        const prompt1Cursor = rpc.getEvents().length;
        const prompt1Response = await rpc.sendCommand({
          id: "plan-p1",
          type: "prompt",
          message: "Explore src/date.ts and src/paged.ts",
        });
        expect(prompt1Response).toMatchObject({
          success: true,
          command: "prompt",
          data: { disposition: "started" },
        });
        const settled1 = await rpc.waitForEvent({
          predicate: isAgentSettled,
          fromIndex: prompt1Cursor,
        });
        expect(settled1).toMatchObject({
          type: "agent_settled",
          aborted: false,
        });

        const prompt1Events = rpc.getEvents().slice(prompt1Cursor);
        const settled1Statuses = prompt1Events.flatMap((event) => {
          const payload = parsePlanStatusEvent(event);
          return payload?.phase === "settled" ? [payload] : [];
        });
        expect(settled1Statuses).toEqual([
          {
            version: 1,
            phase: "settled",
            runId: PLANNING_CONV_RUN_ID,
            correlation: PLANNING_CONV_CORRELATION,
            cwd: canonicalProject,
            promptOrdinal: 1,
          },
        ]);

        const tracker = createVisibleReadTracker();
        prompt1Events.forEach((event) => {
          if (event["type"] === "tool_execution_start") {
            tracker.recordToolExecutionStart(event);
          } else if (event["type"] === "tool_execution_end") {
            tracker.recordToolExecutionEnd(event);
          }
        });
        const reads = tracker.getReads();
        await expect(
          verifyFindings({
            scope,
            findings: [
              {
                observation: "date.ts returns null.",
                path: "src/date.ts",
                line: 1,
                excerpt: "return null",
              },
              {
                observation: "paged.ts line 12 was read.",
                path: "src/paged.ts",
                line: 12,
                excerpt: "line-12",
              },
            ],
            reads,
          }),
        ).resolves.toBeUndefined();
        await expect(
          verifyFindings({
            scope,
            findings: [
              {
                observation: "paged.ts line 13 was outside limit.",
                path: "src/paged.ts",
                line: 13,
                excerpt: "line-13",
              },
            ],
            reads,
          }),
        ).rejects.toThrow(/--magpie-plan/);

        const prompt2Cursor = rpc.getEvents().length;
        const prompt2Response = await rpc.sendCommand({
          id: "plan-p2",
          type: "prompt",
          message: "Draft the spec and plan",
        });
        expect(prompt2Response).toMatchObject({
          success: true,
          command: "prompt",
          data: { disposition: "started" },
        });
        const settled2 = await rpc.waitForEvent({
          predicate: isAgentSettled,
          fromIndex: prompt2Cursor,
        });
        expect(settled2).toMatchObject({
          type: "agent_settled",
          aborted: false,
        });
        const settled2Statuses = rpc
          .getEvents()
          .slice(prompt2Cursor)
          .flatMap((event) => {
            const payload = parsePlanStatusEvent(event);
            return payload?.phase === "settled" ? [payload] : [];
          });
        expect(settled2Statuses).toEqual([
          {
            version: 1,
            phase: "settled",
            runId: PLANNING_CONV_RUN_ID,
            correlation: PLANNING_CONV_CORRELATION,
            cwd: canonicalProject,
            promptOrdinal: 2,
          },
        ]);
      },
    });
  }, 45_000);

  it("emits no planning readiness and zero chat requests when failMagpieReloadMarkerPath is pre-created", async () => {
    let chatCalls = 0;
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: (request) => {
          chatCalls += 1;
          return createTextReplyStep("UNREACHABLE")(request);
        },
      },
    });
    const markerPath = join(fixture.root, "fail-magpie-startup-marker");
    await writeFile(markerPath, "FAIL\n", "utf8");
    const extraArgs = buildPlanningChildArgvSuffix({
      runId: PLANNING_CONV_RUN_ID,
      correlation: PLANNING_CONV_CORRELATION,
    }).slice(2);

    const rpc = await startRpcDriver({
      fixture,
      extraArgs,
      failMagpieReloadMarkerPath: markerPath,
    });
    try {
      await waitForRpcDriverExit({ rpc, deadlineMs: Date.now() + 15_000 });
      const exitResult = await rpc.close();
      expect(exitResult.code).toBe(1);
      expect(exitResult.stderr).toContain("Failed to load extension");
      const planReadyStatuses = rpc.getEvents().flatMap((event) => {
        const payload = parsePlanStatusEvent(event);
        return payload?.phase === "ready" ? [payload] : [];
      });
      expect(planReadyStatuses).toHaveLength(0);
      expect(chatCalls).toBe(0);
    } finally {
      await rpc.close();
    }

    const cliResult = await fixture.runCli({
      args: ["--no-session", "--mode", "json", "--print"],
      input: "Must fail before chat\n",
      failMagpieReloadMarkerPath: markerPath,
    });
    expect(cliResult.timedOut).toBe(false);
    expect(cliResult.code).toBe(1);
    expect(cliResult.stderr).toContain("Failed to load extension");
    expect(cliResult.chatRequests).toHaveLength(0);
  }, 30_000);
});
