import { afterEach, describe, expect, it } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTrackedFixture,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { CliFixture } from "./cliFixture/cliFixture.types.ts";
import { estimateChatPayloadTokens } from "./cliFixture/cliFixtureSseHelpers.ts";
import { isAgentSettled, withRpcDriver } from "./cliIntegrityRpcHelpers.ts";
import {
  createAbortStageResponse,
  createDeferred,
} from "./cliIntegritySseHelpers.ts";

const fixtures: CliFixture[] = [];

const _NOTICE =
  "Checks unverified: no checks were declared with --magpie-checks.";

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

/** Blocks this test process so both child pipes fill before either is read. */
function _pauseTestProcess(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

describe("RPC driver stderr ordering", () => {
  it("waits for stderr written before an RPC event that was read first", async () => {
    const streamStarted = createDeferred<void>();
    const streamRelease = createDeferred<void>();
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          (request) => {
            return createAbortStageResponse({
              tokens: estimateChatPayloadTokens(request.body),
              onDeltaSent: () => {
                streamStarted.resolve();
              },
              release: streamRelease.promise,
            });
          },
        ]),
      },
    });

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        try {
          const cursor = rpc.getEvents().length;
          const prompt = rpc.sendCommand({
            id: "p-order",
            type: "prompt",
            message: "Stream then cancel.",
          });
          await streamStarted.promise;
          const abort = rpc.sendCommand({ id: "abort-order", type: "abort" });
          _pauseTestProcess(250);
          await Promise.all([prompt, abort]);
          await rpc.waitForEvent({
            predicate: isAgentSettled,
            fromIndex: cursor,
          });
          expect(await rpc.waitForStderr({ text: _NOTICE })).toContain(_NOTICE);
        } finally {
          streamRelease.resolve();
        }
      },
    });
  }, 45_000);
});
