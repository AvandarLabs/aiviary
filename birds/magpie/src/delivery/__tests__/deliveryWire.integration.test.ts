import { afterEach, describe, expect, it } from "vitest";
import { extractRequestMessages } from "../../guards/__tests__/cliEvidenceHelpers.ts";
import {
  closeTrackedFixtures,
  type ScriptedChatStep,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import { readChatMessageText } from "../../planning/__tests__/cliPlanningSafetyAssertHelpers.ts";
import { DEFAULT_GOAL } from "../../planning/__tests__/cliPlanningSafetyFixtures.ts";
import {
  assertWireSchemaParity,
  createOneQuestionFullExploreHandler,
  extractWireShape,
} from "../../planning/__tests__/cliPlanningSafetyWireHelpers.ts";
import type {
  CliFixture,
  CliHttpRequest,
} from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { estimateChatPayloadTokens } from "../../runtime/__tests__/cliFixture/cliFixtureSseHelpers.ts";
import {
  EMPTY_REVIEW,
  createDeliveryProject,
  createTestTurns,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  createBugFinding,
  createReviewTurns,
  createSourceTurns,
} from "./cliRoundsTestHelpers.ts";

const _fixtures: CliFixture[] = [];

/** One stage of a build that asks the model, with its scripted turns. */
type ModelStage = { name: string; chatSteps: ScriptedChatStep[] };

/** What one stage adds to an ordinary launch, and how much work it was. */
type StageCost = {
  name: string;
  /** UTF-8 bytes of the message with which the stage starts. */
  messageBytes: number;
  /** Estimated tokens of its first request beyond an ordinary first one. */
  addedTokens: number;
  turns: number;
  toolCalls: number;
  /** Time from its first request to that of the next stage. */
  elapsedMs: number;
};

const _MODEL_STAGES: ModelStage[] = [
  { name: "T1", chatSteps: createTestTurns() },
  { name: "T2", chatSteps: createSourceTurns("fixed\nbug one\n") },
  {
    name: "review 1",
    chatSteps: createReviewTurns([createBugFinding({ bug: "bug one" })]),
  },
  { name: "fix R1F1", chatSteps: createSourceTurns("fixed\n") },
  { name: "review 2", chatSteps: EMPTY_REVIEW },
];

/** The messages of this small plan must stay small as well. */
const _MAX_MESSAGE_BYTES = 4 * 1024;

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Counts the answers of tools in one request. */
function _countToolAnswers(request: Readonly<CliHttpRequest>): number {
  return extractRequestMessages(request.body).filter((message) => {
    return message["role"] === "tool";
  }).length;
}

/** Measures each stage from the requests that it sent. */
function _measureStages(
  options: Readonly<{
    requests: readonly CliHttpRequest[];
    requestTimes: readonly number[];
    endedAt: number;
    ordinaryBody: unknown;
  }>,
): StageCost[] {
  const { requests, requestTimes, endedAt, ordinaryBody } = options;
  let firstIndex = 0;
  return _MODEL_STAGES.map(({ name, chatSteps }) => {
    const startIndex = firstIndex;
    firstIndex += chatSteps.length;
    const stageRequests = requests.slice(startIndex, firstIndex);
    const [firstRequest] = stageRequests;
    const lastRequest = stageRequests.at(-1);
    if (firstRequest === undefined || lastRequest === undefined) {
      throw new Error(`Stage ${name} sent no request.`);
    }
    const message = extractRequestMessages(firstRequest.body).at(-1);
    return {
      name,
      messageBytes: Buffer.byteLength(readChatMessageText(message)),
      addedTokens:
        estimateChatPayloadTokens(firstRequest.body) -
        estimateChatPayloadTokens(ordinaryBody),
      turns: stageRequests.length,
      toolCalls:
        _countToolAnswers(lastRequest) - _countToolAnswers(firstRequest),
      elapsedMs:
        (requestTimes[firstIndex] ?? endedAt) - (requestTimes[startIndex] ?? 0),
    };
  });
}

describe("the requests of a build", () => {
  it("have the prompt and tools of an ordinary launch", async () => {
    const project = await createDeliveryProject({ tracked: _fixtures });
    const { fixture } = project;
    const ordinary = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });
    expect(ordinary.code, ordinary.stderr).toBe(0);
    const ordinaryBody = ordinary.chatRequests[0]?.body;
    const ordinaryShape = extractWireShape(ordinaryBody);
    const planning = await fixture.runCli({
      args: ["--magpie-plan", "--goal", DEFAULT_GOAL, "--depth", "full"],
      handlers: { chat: createOneQuestionFullExploreHandler("call_plan") },
    });
    expect(planning.code, planning.stderr).toBe(0);

    const requestTimes: number[] = [];
    const build = await project.runBuild({
      args: [project.plan.runId, "--non-interactive"],
      chatSteps: _MODEL_STAGES.flatMap(({ chatSteps }) => {
        return chatSteps.map((step): ScriptedChatStep => {
          return (request) => {
            requestTimes.push(Date.now());
            return step(request);
          };
        });
      }),
    });
    const { report } = readDeliveryResult(build);
    expect(report.findings).toMatchObject([{ status: "fixed" }]);

    const requests = [...planning.chatRequests, ...build.chatRequests];
    requests.forEach((request) => {
      assertWireSchemaParity({ actualBody: request.body, ordinaryShape });
    });

    const costs = _measureStages({
      requests: build.chatRequests,
      requestTimes,
      endedAt: Date.now(),
      ordinaryBody,
    });
    expect(costs).toMatchObject([
      { name: "T1", turns: 2, toolCalls: 1 },
      { name: "T2", turns: 2, toolCalls: 1 },
      { name: "review 1", turns: 2, toolCalls: 1 },
      { name: "fix R1F1", turns: 2, toolCalls: 1 },
      { name: "review 2", turns: 1, toolCalls: 0 },
    ]);
    costs.forEach((cost) => {
      expect(cost.messageBytes).toBeGreaterThan(0);
      expect(cost.messageBytes).toBeLessThan(_MAX_MESSAGE_BYTES);
      expect(cost.addedTokens).toBeGreaterThan(0);
      expect(cost.elapsedMs).toBeGreaterThanOrEqual(0);
    });
  }, 180_000);
});
