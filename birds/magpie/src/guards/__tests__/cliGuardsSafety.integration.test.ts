import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { parseJsonLines } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import {
  sendSettledPrompt,
  withRpcDriver,
} from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  findToolExecutionEnd,
  isConfirmRequest,
  makeBashToolCallFromOptions,
  measureAddedToolContentContext,
  readToolResultText,
} from "./cliGuardsHelpers.ts";
import {
  MAX_REPAIR_FEEDBACK_BYTES,
  assertFirstRequestParity,
  assertRpcConsentFilesystem,
  makeHeadlessDenySteps,
  makeRpcConsentSteps,
  runMeasuredRepairScenario,
  runRpcConfirmPrompt,
  runRpcExpiredConfirm,
  seedRpcConsentDirs,
} from "./cliGuardsSafetyHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

describe("Magpie real-CLI safety and consent guards", () => {
  it.each([
    { label: "without declared checks", withPassingCheck: false },
    { label: "with a passing declared check", withPassingCheck: true },
  ])(
    "preserves the exact first-request prompt, tool hashes, and zero initial overhead $label",
    async ({ withPassingCheck }) => {
      const fixture = await createTrackedFixture({ tracked: fixtures });
      const extraArgs: string[] = [];
      if (withPassingCheck) {
        await writeFile(join(fixture.project, "seed.txt"), "ok\n", "utf8");
        extraArgs.push(
          `--magpie-checks=${JSON.stringify([{ id: "seed", command: "test -s seed.txt" }])}`,
        );
      }
      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session", ...extraArgs],
        input: "Reply with OK.\n",
      });

      expect(result.timedOut).toBe(false);
      expect(result.code, result.stderr).toBe(0);
      expect(result.chatRequests).toHaveLength(1);
      await assertFirstRequestParity({
        fixtureRoot: fixture.root,
        body: result.chatRequests[0]?.body,
      });
    },
    30_000,
  );

  it("measures bounded repair feedback message bytes, payload delta, and token delta for unclipped and clipped failures", async () => {
    const silent = await runMeasuredRepairScenario({
      tracked: fixtures,
      checkId: "status",
      command: "grep -qx AFTER status.txt",
    });
    expect(silent.repairContent).toContain("status (exit 1): (no output)");
    expect(silent.addedMessageBytes).toBe(158);
    expect(silent.serializedPayloadDelta).toBe(214);
    expect(silent.addedEstimatedTokens).toBe(54);

    const shortOutput = await runMeasuredRepairScenario({
      tracked: fixtures,
      checkId: "unit",
      command:
        "node -e \"process.stderr.write('AssertionError: expected AFTER\\n'); process.exit(1);\"",
    });
    expect(shortOutput.repairContent).toContain(
      "unit (exit 1): AssertionError: expected AFTER\\n",
    );
    expect(shortOutput.addedMessageBytes).toBe(177);
    expect(shortOutput.serializedPayloadDelta).toBe(234);
    expect(shortOutput.addedEstimatedTokens).toBe(59);

    const clipped = await runMeasuredRepairScenario({
      tracked: fixtures,
      checkId: "noisy",
      command:
        "node -e 'process.stdout.write(\"FAIL_LINE_0123456789\\n\".repeat(300)); process.exit(2);'",
    });
    expect(clipped.repairContent).toContain("noisy (exit 2): [truncated]");
    expect(clipped.addedMessageBytes).toBe(MAX_REPAIR_FEEDBACK_BYTES);
    expect(clipped.serializedPayloadDelta).toBe(4_331);
    expect(clipped.addedEstimatedTokens).toBe(1_083);
  }, 60_000);

  it("denies confirm-required and protected mutations in headless mode with bounded block reasons", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    const oldDir = join(fixture.project, "old-dir");
    await mkdir(oldDir, { recursive: true });
    await writeFile(join(oldDir, "keep.txt"), "keep\n", "utf8");
    const externalMarker = join(fixture.root, "external-marker.txt");

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Attempt external write and protected compound command.\n",
      handlers: {
        chat: createScriptedChatHandler(makeHeadlessDenySteps(externalMarker)),
      },
    });

    expect(result.code, result.stderr).toBe(0);
    await expect(stat(externalMarker)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      stat(join(fixture.project, ".env.local")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(oldDir, "keep.txt"), "utf8")).toBe("keep\n");
    const events = parseJsonLines(result.stdout);
    expect(
      readToolResultText(
        findToolExecutionEnd({ events, toolCallId: "call_headless_ext" }),
      ),
    ).toContain("unavailable");
    const vetoEnd = findToolExecutionEnd({
      events,
      toolCallId: "call_headless_veto",
    });
    expect(vetoEnd).toMatchObject({ isError: true });
    expect(readToolResultText(vetoEnd)).toContain(".env.local");
    const overhead = measureAddedToolContentContext({
      body: result.chatRequests[1]?.body,
    });
    expect(overhead.addedBytes).toBeGreaterThan(0);
    expect(overhead.addedBytes).toBeLessThan(256);
    expect(overhead.addedTokens).toBeGreaterThan(0);
    expect(overhead.addedTokens).toBeLessThan(64);
  }, 30_000);

  it("enforces protected veto before RPC dialogs and honors RPC confirm false and true", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: { chat: createScriptedChatHandler(makeRpcConsentSteps()) },
    });
    await seedRpcConsentDirs(fixture.project);

    await withRpcDriver({
      fixture,
      run: async (rpc) => {
        const vetoCursor = rpc.getEvents().length;
        await sendSettledPrompt({
          rpc,
          id: "p-veto",
          message: "Run compound protected veto command.",
        });
        expect(rpc.getEvents().slice(vetoCursor).some(isConfirmRequest)).toBe(
          false,
        );
        const declineDialog = await runRpcConfirmPrompt({
          rpc,
          id: "p-decline",
          message: "Delete decline-dir.",
          confirmed: false,
        });
        expect(Number(declineDialog["timeout"])).toBeLessThanOrEqual(60_000);
        const approveDialog = await runRpcConfirmPrompt({
          rpc,
          id: "p-approve",
          message: "Delete approve-dir.",
          confirmed: true,
        });
        expect(String(approveDialog["title"])).toContain("Magpie confirm:");
      },
    });
    await assertRpcConsentFilesystem(fixture.project);
  }, 45_000);

  it("blocks when an RPC confirmation dialog expires after its 60,000 ms limit", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeBashToolCallFromOptions({
              id: "call_rpc_expire",
              command: "rm -rf expire-dir",
            }),
          ),
          createTextReplyStep("RPC_EXPIRE_DONE"),
        ]),
      },
    });
    await mkdir(join(fixture.project, "expire-dir"), { recursive: true });
    await writeFile(join(fixture.project, "expire-dir", "keep.txt"), "stay\n");

    await withRpcDriver({ fixture, run: runRpcExpiredConfirm });
    expect(
      await readFile(join(fixture.project, "expire-dir", "keep.txt"), "utf8"),
    ).toBe("stay\n");
  }, 90_000);
});
