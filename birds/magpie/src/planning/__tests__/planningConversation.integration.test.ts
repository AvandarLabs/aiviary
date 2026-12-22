import { spawn } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  createTrackedFixture,
  makeReadToolCallFromOptions,
  makeWriteToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  DEFAULT_AVAILABLE_MEMORY_BYTES,
  MAGPIE_MAIN_PATH,
} from "../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type {
  CliFixture,
  RpcDriverEvent,
  RpcSessionDriver,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { buildPreloadHref } from "../../runtime/__tests__/cliFixture/cliFixturePreloadHelpers.ts";
import { startRpcDriver } from "../../runtime/__tests__/cliFixture/startRpcDriver.ts";
import {
  isAgentSettled,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import { createVisibleReadTracker, verifyFindings } from "../citations.ts";
import { openConversation } from "../conversation.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  buildPlanningChildArgvSuffix,
  parsePlanningStatusText,
  type PlanningStatusPayload,
} from "../readPolicy.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";

const fixtures: CliFixture[] = [];

const _RUN_ID = "0123456789abcdef0123456789abcdef";
const _CORRELATION = "abcdef0123456789abcdef0123456789";

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Seeds the shared dates example and a 20-line paged file in `project`. */
async function _seedPlanningProject(project: string): Promise<void> {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "date.ts"), "return null\n", "utf8");
  const pagedLines = Array.from({ length: 20 }, (_unused, index) => {
    return `line-${String(index + 1).padStart(2, "0")}`;
  });
  await writeFile(
    join(project, "src", "paged.ts"),
    `${pagedLines.join("\n")}\n`,
    "utf8",
  );
}

/** Parses an authentic `magpie-plan` `setStatus` event or returns undefined. */
function _parsePlanStatusEvent(
  event: Readonly<RpcDriverEvent>,
): PlanningStatusPayload | undefined {
  if (
    event["type"] !== "extension_ui_request" ||
    event["method"] !== "setStatus" ||
    event["statusKey"] !== MAGPIE_PLAN_STATUS_KEY
  ) {
    return undefined;
  }
  return parsePlanningStatusText(event["statusText"]);
}

/** Recursively awaits natural child exit without closing stdin early. */
async function _waitForRpcDriverExit(
  options: Readonly<{ rpc: RpcSessionDriver; deadlineMs: number }>,
): Promise<void> {
  if (!options.rpc.isAlive() || Date.now() >= options.deadlineMs) {
    return;
  }
  await new Promise((resolveTick) => {
    setTimeout(resolveTick, 25);
  });
  return _waitForRpcDriverExit(options);
}

/** Builds a fixture preload `--import` URL for e2e `openConversation`. */
async function _buildConversationPreloadHref(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    logName: string;
    failMagpieReloadMarkerPath?: string;
  }>,
): Promise<string> {
  const preloadHref = pathToFileURL(
    join(options.fixture.root, "cli-preload.mjs"),
  ).href;
  const logPath = join(options.fixture.root, options.logName);
  await writeFile(logPath, "", "utf8");
  return buildPreloadHref({
    logPath,
    role: "wrapper",
    preloadHref,
    ollamaPort: options.fixture.ollamaPort,
    sinkPort: options.fixture.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: DEFAULT_AVAILABLE_MEMORY_BYTES,
    failMagpieReloadMarkerPath: options.failMagpieReloadMarkerPath,
  });
}

describe("planningConversation real RPC integration", () => {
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
    await _seedPlanningProject(fixture.project);
    const canonicalProject = await realpath(fixture.project);
    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });
    const extraArgs = buildPlanningChildArgvSuffix({
      runId: _RUN_ID,
      correlation: _CORRELATION,
    }).slice(2);

    await withRpcDriver({
      fixture,
      extraArgs,
      run: async (rpc) => {
        const readyEvent = await rpc.waitForEvent({
          predicate: (event) => {
            const payload = _parsePlanStatusEvent(event);
            return payload?.phase === "ready";
          },
        });
        expect(_parsePlanStatusEvent(readyEvent)).toEqual({
          version: 1,
          phase: "ready",
          runId: _RUN_ID,
          correlation: _CORRELATION,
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
          const payload = _parsePlanStatusEvent(event);
          return payload?.phase === "settled" ? [payload] : [];
        });
        expect(settled1Statuses).toEqual([
          {
            version: 1,
            phase: "settled",
            runId: _RUN_ID,
            correlation: _CORRELATION,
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
            const payload = _parsePlanStatusEvent(event);
            return payload?.phase === "settled" ? [payload] : [];
          });
        expect(settled2Statuses).toEqual([
          {
            version: 1,
            phase: "settled",
            runId: _RUN_ID,
            correlation: _CORRELATION,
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
      runId: _RUN_ID,
      correlation: _CORRELATION,
    }).slice(2);

    const rpc = await startRpcDriver({
      fixture,
      extraArgs,
      failMagpieReloadMarkerPath: markerPath,
    });
    try {
      await _waitForRpcDriverExit({ rpc, deadlineMs: Date.now() + 15_000 });
      const exitResult = await rpc.close();
      expect(exitResult.code).toBe(1);
      expect(exitResult.stderr).toContain("Failed to load extension");
      const planReadyStatuses = rpc.getEvents().flatMap((event) => {
        const payload = _parsePlanStatusEvent(event);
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

  it("runs openConversation end-to-end against real Magpie and rejects missing readiness or child M3 block promptly with zero chat", async () => {
    let chatCalls = 0;
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          (request) => {
            chatCalls += 1;
            return createToolCallStep(
              makeReadToolCallFromOptions({
                id: "call_e2e_read",
                path: "src/date.ts",
              }),
            )(request);
          },
          (request) => {
            chatCalls += 1;
            return createTextReplyStep('{"stage":"e2e-explore"}')(request);
          },
        ]),
      },
    });
    await _seedPlanningProject(fixture.project);
    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });

    const preloadHref = await _buildConversationPreloadHref({
      fixture,
      logName: "conv-e2e-spawns.jsonl",
    });
    const conversation = await openConversation({
      entry: MAGPIE_MAIN_PATH,
      scope,
      runId: _RUN_ID,
      env: {
        PATH: process.env["PATH"],
        HOME: fixture.home,
        USERPROFILE: fixture.home,
      },
      spawnProcess: (command, args, spawnOptions) => {
        return spawn(command, ["--import", preloadHref, ...args], {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          detached: spawnOptions.detached,
          shell: spawnOptions.shell,
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
    });
    try {
      const reply = await conversation.prompt("Read src/date.ts");
      expect(reply.text).toBe('{"stage":"e2e-explore"}');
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
          ],
          reads: reply.reads,
        }),
      ).resolves.toBeUndefined();
      await conversation.close();
    } finally {
      await conversation.close();
    }
    expect(chatCalls).toBe(2);

    const markerPath = join(fixture.root, "fail-conv-startup");
    await writeFile(markerPath, "FAIL\n", "utf8");
    const failingPreloadHref = await _buildConversationPreloadHref({
      fixture,
      logName: "conv-fail-spawns.jsonl",
      failMagpieReloadMarkerPath: markerPath,
    });
    const callsBeforeFail = chatCalls;
    await expect(
      openConversation({
        entry: MAGPIE_MAIN_PATH,
        scope,
        runId: _RUN_ID,
        startupTimeoutMs: 15_000,
        env: {
          PATH: process.env["PATH"],
          HOME: fixture.home,
          USERPROFILE: fixture.home,
        },
        spawnProcess: (command, args, spawnOptions) => {
          return spawn(command, ["--import", failingPreloadHref, ...args], {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            detached: spawnOptions.detached,
            shell: spawnOptions.shell,
            stdio: ["pipe", "pipe", "pipe"],
          });
        },
      }),
    ).rejects.toThrow(/extension|readiness|failed/i);
    expect(chatCalls).toBe(callsBeforeFail);

    // Child M3 session_start failure (HTTP 500 on child's /api/tags after
    // parent checkModel succeeds) must fail fast without waiting for timeout.
    let childBlockChatCalls = 0;
    const childFailFixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        tags: (_request, context) => {
          return context.callIndex >= 1
            ? { status: 500, body: { error: "simulated child M3 tags error" } }
            : undefined;
        },
        chat: (request) => {
          childBlockChatCalls += 1;
          return createTextReplyStep("UNREACHABLE")(request);
        },
      },
    });
    await _seedPlanningProject(childFailFixture.project);
    const childFailScope = await createPlanningScope({
      cwd: childFailFixture.project,
      home: childFailFixture.birdHome,
      create: false,
    });
    const childFailPreloadHref = await _buildConversationPreloadHref({
      fixture: childFailFixture,
      logName: "conv-child-m3-fail.jsonl",
    });
    const startedAt = Date.now();
    await expect(
      openConversation({
        entry: MAGPIE_MAIN_PATH,
        scope: childFailScope,
        runId: _RUN_ID,
        startupTimeoutMs: 15_000,
        env: {
          PATH: process.env["PATH"],
          HOME: childFailFixture.home,
          USERPROFILE: childFailFixture.home,
        },
        spawnProcess: (command, args, spawnOptions) => {
          return spawn(command, ["--import", childFailPreloadHref, ...args], {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            detached: spawnOptions.detached,
            shell: spawnOptions.shell,
            stdio: ["pipe", "pipe", "pipe"],
          });
        },
      }),
    ).rejects.toThrow(/blocked|preflight|runtime/i);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(childBlockChatCalls).toBe(0);
  }, 60_000);
});
