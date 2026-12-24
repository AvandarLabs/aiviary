import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  makeReadToolCallFromOptions,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { MAGPIE_MAIN_PATH } from "../../runtime/__tests__/cliFixture/cliFixture.constants.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { verifyFindings } from "../citations/citationsHelpers.ts";
import { openConversation } from "../conversation/openConversation.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";
import {
  PLANNING_CONV_RUN_ID,
  buildConversationPreloadHref,
  seedPlanningProject,
} from "./planningConversationIntegrationHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

describe("planningConversation openConversation end-to-end integration", () => {
  it("runs openConversation end-to-end against real Magpie and rejects missing readiness or child runtime block promptly with zero chat", async () => {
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
    await seedPlanningProject(fixture.project);
    const scope = await createPlanningScope({
      cwd: fixture.project,
      home: fixture.birdHome,
      create: false,
    });

    const preloadHref = await buildConversationPreloadHref({
      fixture,
      logName: "conv-e2e-spawns.jsonl",
    });
    const conversation = await openConversation({
      entry: MAGPIE_MAIN_PATH,
      scope,
      runId: PLANNING_CONV_RUN_ID,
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
    const failingPreloadHref = await buildConversationPreloadHref({
      fixture,
      logName: "conv-fail-spawns.jsonl",
      failMagpieReloadMarkerPath: markerPath,
    });
    const callsBeforeFail = chatCalls;
    await expect(
      openConversation({
        entry: MAGPIE_MAIN_PATH,
        scope,
        runId: PLANNING_CONV_RUN_ID,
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

    // Child runtime session_start failure (HTTP 500 on child's /api/tags after
    // parent checkModel succeeds) must fail fast without waiting for timeout.
    let childBlockChatCalls = 0;
    const childFailFixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        tags: (_request, context) => {
          return context.callIndex >= 1
            ? { status: 500, body: { error: "simulated child tags error" } }
            : undefined;
        },
        chat: (request) => {
          childBlockChatCalls += 1;
          return createTextReplyStep("UNREACHABLE")(request);
        },
      },
    });
    await seedPlanningProject(childFailFixture.project);
    const childFailScope = await createPlanningScope({
      cwd: childFailFixture.project,
      home: childFailFixture.birdHome,
      create: false,
    });
    const childFailPreloadHref = await buildConversationPreloadHref({
      fixture: childFailFixture,
      logName: "conv-child-runtime-fail.jsonl",
    });
    const startedAt = Date.now();
    await expect(
      openConversation({
        entry: MAGPIE_MAIN_PATH,
        scope: childFailScope,
        runId: PLANNING_CONV_RUN_ID,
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
    ).rejects.toThrow("Ollama returned HTTP 500 during GET /api/tags");
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(childBlockChatCalls).toBe(0);
  }, 60_000);
});
