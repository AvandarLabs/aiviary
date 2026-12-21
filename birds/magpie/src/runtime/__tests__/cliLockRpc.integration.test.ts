import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import { writeReloadProbeExtension } from "./cliFixture/cliFixtureSessionHelpers.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import {
  assertFailedReloadBlocksPrompt,
  assertForkNewAndHealthyReload,
  assertSwitchAndModelRestore,
  assertValidJsonlOutput,
  isBlockedStatus,
  isReadyStatus,
  seedSessionSwitchFiles,
  triggerReloadLatch,
  withRpcSession,
} from "./cliLockHelpers.ts";
import { createSyntheticPsPayload } from "./observations.ts";

const fixtures: CliFixture[] = [];

async function _buildFixture(
  options: Readonly<{
    initialResident?: "warm" | "cold";
    handlers?: Readonly<CliServerHandlers>;
  }> = {},
): Promise<CliFixture> {
  const fixture = await createCliFixture({
    initialResident: options.initialResident ?? "warm",
    handlers: options.handlers,
  });
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI RPC lifecycle and reload latching", () => {
  it("publishes RPC status events, denies foreign switches, and completes same-dir restore, fork, new, and healthy reload", async () => {
    const fixture = await _buildFixture();
    const { foreignFile, sameDirFile, reloadExt } =
      await seedSessionSwitchFiles(fixture);

    await withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      run: async (rpc) => {
        const readyStatus = await rpc.waitForStatus({
          predicate: isReadyStatus,
        });
        expect(readyStatus).toContain(
          `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
        );
        expect(readyStatus).toContain("?/131072");
        await assertSwitchAndModelRestore({ rpc, foreignFile, sameDirFile });
        await assertForkNewAndHealthyReload(rpc);
      },
    });
  }, 45_000);

  it("keeps RPC reload failure latched across reloads without shutting down, while fresh processes succeed", async () => {
    let dropResident = false;
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });
    const reloadExt = await writeReloadProbeExtension(fixture.root);

    await withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: isReadyStatus });
        await triggerReloadLatch({
          rpc,
          onDrop: () => {
            dropResident = true;
          },
        });
        expect(rpc.isAlive()).toBe(true);
        expect(rpc.getStderr()).toContain("ollama ps");

        const postLatchCursor = rpc.getStatusHistory().length;
        dropResident = false;
        await rpc.sendCommand({
          id: "reload-after-latch",
          type: "prompt",
          message: "/probe-reload",
        });
        await rpc.waitForStatus({
          predicate: isBlockedStatus,
          fromIndex: postLatchCursor,
        });
        const transitions = rpc.getStatusHistory().slice(postLatchCursor);
        expect(transitions).toContain(undefined);
        expect(
          transitions.some((text) => {
            return (
              text !== undefined &&
              (text.startsWith("ready ·") || text.startsWith("waiting ·"))
            );
          }),
        ).toBe(false);

        const blocked = await rpc.sendCommand({
          id: "blocked-prompt",
          type: "prompt",
          message: "should not reach provider",
        });
        expect(blocked).toMatchObject({
          success: true,
          data: { disposition: "handled" },
        });
        expect(rpc.isAlive()).toBe(true);
        assertValidJsonlOutput(rpc);
      },
    });

    expect(chatPaths).toHaveLength(0);
    const healthy = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });
    expect(healthy.timedOut).toBe(false);
    expect(healthy.code, healthy.stderr).toBe(0);
    expect(healthy.chatRequests).toHaveLength(1);
    expect(healthy.sinkHits).toBe(0);
  }, 45_000);

  it("blocks provider chat with diagnostic when magpieModelLock fails to reload after a healthy session", async () => {
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });
    const reloadExt = await writeReloadProbeExtension(fixture.root);
    const markerPath = join(fixture.root, "fail-magpie-reload");

    await withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: isReadyStatus });
        await assertFailedReloadBlocksPrompt({
          rpc,
          markerPath,
          expectedStderrFragment: "session replacement",
        });
      },
    });
    expect(chatPaths).toHaveLength(0);
  }, 45_000);

  it("blocks provider chat with diagnostic when magpieModelLock fails to reload after a latched failure", async () => {
    let dropResident = false;
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });
    const reloadExt = await writeReloadProbeExtension(fixture.root);
    const markerPath = join(fixture.root, "fail-magpie-reload-latched");

    await withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: isReadyStatus });
        await triggerReloadLatch({
          rpc,
          onDrop: () => {
            dropResident = true;
          },
        });
        dropResident = false;
        await assertFailedReloadBlocksPrompt({
          rpc,
          markerPath,
          expectedStderrFragment: "ollama ps",
        });
      },
    });
    expect(chatPaths).toHaveLength(0);
  }, 45_000);
});
