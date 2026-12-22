import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { withRpcDriver } from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  makeFinalVerifyCancelCheckCommand,
  runRpcFinalVerificationAbortAndFreshPrompt,
  runRpcPostCompletionBarrierAbortAndFreshPrompt,
  runRpcPreSettleQueuedFollowUp,
} from "./cliEvidenceRpcAbortHelpers.ts";
import {
  assertHeadlessConsentDenied,
  runRpcAlienCwdRefusal,
  runRpcConsentDeclineThenApprove,
  seedSessionWithAlternateCwd,
} from "./cliEvidenceRpcConsentHelpers.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createTrackedFixture,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

describe("Magpie real-CLI evidence RPC verification, cwd, and consent", () => {
  it("defeats a provisional pass as unverified when RPC abort arrives after entering final verification in agent_before_settle", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("PROVISIONAL_PASS_BEFORE_ABORT"),
          createTextReplyStep("FRESH_VERIFIED_AFTER_FINAL_ABORT"),
        ]),
      },
    });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const coordinationDirectory = join(fixture.root, "rpc-final-abort-coord");
    await mkdir(coordinationDirectory, { recursive: true });
    const baselineDoneFile = join(coordinationDirectory, "baseline.done");
    const completionEnteredFile = join(
      coordinationDirectory,
      "completion.entered",
    );
    const completionReleaseFile = join(
      coordinationDirectory,
      "completion.release",
    );
    const checks = JSON.stringify([
      {
        id: "final-gate",
        command: makeFinalVerifyCancelCheckCommand({
          baselineDoneFile,
          completionEnteredFile,
          completionReleaseFile,
        }),
      },
    ]);
    await withRpcDriver({
      fixture,
      extraArgs: [`--magpie-checks=${checks}`],
      run: (rpc) => {
        return runRpcFinalVerificationAbortAndFreshPrompt({
          rpc,
          birdHome: fixture.birdHome,
          completionEnteredFile,
          completionReleaseFile,
        });
      },
    });
  }, 60_000);

  it("defeats a provisional green pass when real RPC abort arrives during the last acceptance wait inside agent_settled", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("PROVISIONAL_GREEN_BEFORE_BARRIER_ABORT"),
          createTextReplyStep("FRESH_VERIFIED_AFTER_BARRIER_ABORT"),
        ]),
      },
    });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const barrierDir = join(fixture.root, "rpc-final-barrier-coord");
    await mkdir(barrierDir, { recursive: true });
    const barrierEnteredFile = join(barrierDir, "barrier.entered");
    const barrierReleaseFile = join(barrierDir, "barrier.release");
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    await withRpcDriver({
      fixture,
      extraArgs: [`--magpie-checks=${checks}`],
      finalVerifyBarrier: {
        stage: "post-end-acceptance",
        enteredPath: barrierEnteredFile,
        releasePath: barrierReleaseFile,
      },
      run: (rpc) => {
        return runRpcPostCompletionBarrierAbortAndFreshPrompt({
          rpc,
          birdHome: fixture.birdHome,
          barrierEnteredFile,
          barrierReleaseFile,
        });
      },
    });
  }, 60_000);

  it("Review3 #2: keeps the run ledger writable when RPC follow_up is queued during pre-settlement verification and records attempt 2 cleanly", async () => {
    let chatCalls = 0;
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          (request) => {
            chatCalls += 1;
            return createTextReplyStep("TURN_1_COMPLETE")(request);
          },
          (request) => {
            chatCalls += 1;
            return createTextReplyStep("TURN_2_FOLLOWUP_COMPLETE")(request);
          },
        ]),
      },
    });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const barrierDir = join(fixture.root, "rpc-followup-barrier-coord");
    await mkdir(barrierDir, { recursive: true });
    const barrierEnteredFile = join(barrierDir, "followup.entered");
    const barrierReleaseFile = join(barrierDir, "followup.release");
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    await withRpcDriver({
      fixture,
      extraArgs: [`--magpie-checks=${checks}`],
      finalVerifyBarrier: {
        stage: "pre-settle-cwd",
        enteredPath: barrierEnteredFile,
        releasePath: barrierReleaseFile,
      },
      run: (rpc) => {
        return runRpcPreSettleQueuedFollowUp({
          rpc,
          birdHome: fixture.birdHome,
          barrierEnteredFile,
          barrierReleaseFile,
          getChatCalls: () => {
            return chatCalls;
          },
        });
      },
    });
  }, 60_000);

  it("refuses declared checks across RPC session replacement into another cwd while keeping launch cwd pinned", async () => {
    let chatCalls = 0;
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          (request) => {
            chatCalls += 1;
            return createTextReplyStep("MUST_NOT_RUN")(request);
          },
        ]),
      },
    });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const otherProject = join(fixture.root, "other-project");
    await mkdir(otherProject, { recursive: true });
    await writeFile(join(otherProject, "status.txt"), "AFTER\n", "utf8");
    const switchTarget = await seedSessionWithAlternateCwd({
      fixture,
      targetCwd: otherProject,
    });
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    await withRpcDriver({
      fixture,
      extraArgs: [`--magpie-checks=${checks}`],
      run: (rpc) => {
        return runRpcAlienCwdRefusal({
          rpc,
          switchTarget,
          birdHome: fixture.birdHome,
          getChatCalls: () => {
            return chatCalls;
          },
        });
      },
    });
  }, 45_000);

  it("enforces per-operation safety consent for declared checks in headless and RPC modes without destructive commands", async () => {
    await assertHeadlessConsentDenied(fixtures);
    let rpcChatCalls = 0;
    const rpcFixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          (request) => {
            rpcChatCalls += 1;
            return createTextReplyStep("RPC_CONSENT_CHECK_OK")(request);
          },
        ]),
      },
    });
    await writeFile(join(rpcFixture.project, "status.txt"), "AFTER\n");
    const rpcMarker = join(rpcFixture.root, "rpc-consent.txt");
    const rpcChecks = JSON.stringify([
      {
        id: "consent",
        command: `touch '${rpcMarker}' && grep -qx AFTER status.txt`,
      },
    ]);
    await withRpcDriver({
      fixture: rpcFixture,
      extraArgs: [`--magpie-checks=${rpcChecks}`],
      run: (rpc) => {
        return runRpcConsentDeclineThenApprove({
          rpc,
          marker: rpcMarker,
          getChatCalls: () => {
            return rpcChatCalls;
          },
        });
      },
    });
  }, 60_000);
});
