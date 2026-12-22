import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readLedgerRows } from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import { withRpcDriver } from "../../runtime/__tests__/cliIntegrityRpcHelpers.ts";
import {
  buildPaddedPrompt,
  createFollowUpTextResponse,
  createWriteMarkerResponse,
} from "../../runtime/__tests__/cliIntegritySseHelpers.ts";
import {
  REPEAT_PASSAGE_UNIT,
  findEndRows,
  findResultRows,
  makeJsonCheckArgsFromChecks,
} from "./cliEvidenceHelpers.ts";
import {
  makeControlledCancelCheckCommand,
  runRpcCheckAbortAndFreshPrompt,
} from "./cliEvidenceRpcAbortHelpers.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolBatchStep,
  createToolCallStep,
  createTrackedFixture,
  listGuardRunDirectories,
  makeReadToolCallFromOptions,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

describe("Magpie real-CLI evidence precedence and RPC cancellation", () => {
  it("keeps unrecovered length stops unverified under one-shot runtime truncation precedence", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n");
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    const result = await fixture.runCli({
      args: [
        "--mode",
        "json",
        "--print",
        "--no-session",
        `--magpie-checks=${checks}`,
      ],
      input: "Truncate answer.\n",
      handlers: {
        chat: createScriptedChatHandler([
          (request) => {
            return createFollowUpTextResponse({
              body: request.body,
              text: "TRUNCATED_PARTIAL",
              finishReason: "length",
            });
          },
        ]),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/output token limit|truncated/i);
    expect(result.stderr).not.toContain("Verified 1");
    expect(result.stderr).not.toContain("Checks unverified:");
    const dirs = await listGuardRunDirectories(fixture.birdHome);
    const ledger = await readLedgerRows(dirs[0] ?? "");
    expect(findResultRows(ledger)).toHaveLength(1);
    expect(findEndRows(ledger)).toEqual([
      expect.objectContaining({ type: "end", verdict: "unverified" }),
    ]);
  }, 30_000);

  it("preserves runtime refusal precedence with no marker write and unfinalized ledger", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n");
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    const result = await fixture.runCli({
      args: makeJsonCheckArgsFromChecks(checks),
      input: buildPaddedPrompt({
        sentinel: "EVIDENCE_M3_PREC_SECRET",
        tokenPadding: 9_000,
      }),
      handlers: {
        chat: createScriptedChatHandler([
          () => {
            return createWriteMarkerResponse({
              markerPath: "marker.txt",
              markerContent: "must-not-write\n",
              text: REPEAT_PASSAGE_UNIT.repeat(3),
              usage: {
                prompt_tokens: 1,
                completion_tokens: 12,
                total_tokens: 13,
              },
            });
          },
        ]),
      },
    });
    expect(result.code).toBe(1);
    await expect(
      stat(join(fixture.project, "marker.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.stderr).toContain("possible input truncation");
    expect(result.stderr).not.toContain("Verified 1");
    expect(result.stderr).not.toContain("Checks unverified:");
    const ledger = await readLedgerRows(
      (await listGuardRunDirectories(fixture.birdHome))[0] ?? "",
    );
    expect(findResultRows(ledger)).toHaveLength(1);
    expect(findEndRows(ledger)).toEqual([]);
  }, 30_000);

  it("preserves guard stop precedence with single hand-back and unverified ledger", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await Promise.all([
      writeFile(join(fixture.project, "status.txt"), "AFTER\n"),
      writeFile(join(fixture.project, "seed.txt"), "seed\n"),
    ]);
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
    ]);
    const result = await fixture.runCli({
      args: [
        "--mode",
        "json",
        "--print",
        "--no-session",
        `--magpie-checks=${checks}`,
      ],
      input: "Trigger repetition stop with passing checks.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeReadToolCallFromOptions({ id: "call_m4_r1", path: "seed.txt" }),
          ),
          createToolCallStep(
            makeReadToolCallFromOptions({ id: "call_m4_r2", path: "seed.txt" }),
          ),
          createToolBatchStep([
            makeReadToolCallFromOptions({ id: "call_m4_r3", path: "seed.txt" }),
            makeReadToolCallFromOptions({ id: "call_m4_r4", path: "seed.txt" }),
            makeReadToolCallFromOptions({ id: "call_m4_r5", path: "seed.txt" }),
          ]),
        ]),
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Magpie stopped the run:");
    expect(result.stderr).toContain("checks unverified");
    expect(result.stderr).not.toContain("Verified 1");
    expect(result.stderr).not.toContain("Checks unverified:");
    const dirs = await listGuardRunDirectories(fixture.birdHome);
    const ledger = await readLedgerRows(dirs[0] ?? "");
    expect(findEndRows(ledger)).toEqual([
      expect.objectContaining({ type: "end", verdict: "unverified" }),
    ]);
  }, 30_000);

  it("cancels a controlled RPC check, kills its process group without delayed writes, and verifies a fresh prompt in a distinct ledger", async () => {
    const fixture = await createTrackedFixture({
      tracked: fixtures,
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("FRESH_RPC_AFTER_CHECK_CANCEL"),
        ]),
      },
    });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const coordinationDirectory = join(fixture.root, "rpc-cancel-coord");
    await mkdir(coordinationDirectory, { recursive: true });
    const holdFile = join(coordinationDirectory, "hold.flag");
    const startedFile = join(coordinationDirectory, "started.flag");
    const delayedFile = join(coordinationDirectory, "delayed.txt");
    await writeFile(holdFile, "HOLD\n", "utf8");
    const checks = JSON.stringify([
      {
        id: "controlled",
        command: makeControlledCancelCheckCommand({
          holdFile,
          startedFile,
          delayedFile,
        }),
      },
    ]);
    await withRpcDriver({
      fixture,
      extraArgs: [`--magpie-checks=${checks}`],
      run: (rpc) => {
        return runRpcCheckAbortAndFreshPrompt({
          rpc,
          birdHome: fixture.birdHome,
          holdFile,
          startedFile,
          delayedFile,
        });
      },
    });
  }, 60_000);
});
