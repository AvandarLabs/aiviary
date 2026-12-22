import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import {
  parseJsonLines,
  readLedgerRows,
} from "../../runtime/__tests__/cliFixture/cliFixtureSessionHelpers.ts";
import {
  CHECKS_FIX_EXAMPLE,
  OMITTED_WARNING,
  assertPrecedenceNetworkFree,
  assertRedToGreenLedgerAndFiles,
  assertRedToGreenWires,
  extractResultExits,
  findEndRows,
  findResultRows,
  makeExpectedNoisyOutput,
  makeJsonCheckArgsFromChecks,
  makeNoisyFailureCommand,
  makeRedToGreenChatSteps,
} from "./cliEvidenceHelpers.ts";
import {
  assertPersistentRedLedger,
  assertPersistentRedRequests,
} from "./cliEvidencePersistentRedHelpers.ts";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createToolCallStep,
  createTrackedFixture,
  listGuardRunDirectories,
  makeEditToolCallFromOptions,
} from "./cliGuardsHelpers.ts";

const fixtures: CliFixture[] = [];

afterEach(async () => {
  await closeTrackedFixtures(fixtures);
});

describe("Magpie real-CLI evidence gate and ledger", () => {
  it("runs red baseline before first chat, repairs after feedback, and verifies green with private retention under --no-session", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "BEFORE\n", "utf8");
    const checks = JSON.stringify([
      { id: "status", command: "grep -qx AFTER status.txt" },
      { id: "nonempty", command: "test -s status.txt" },
    ]);
    let baselineRowsAtFirstChat: Array<Record<string, unknown>> = [];
    const result = await fixture.runCli({
      args: [
        "--mode",
        "json",
        "--print",
        "--no-session",
        `--magpie-checks=${checks}`,
      ],
      input: "Update status.txt from BEFORE to AFTER.\n",
      timeoutMs: 30_000,
      handlers: {
        chat: makeRedToGreenChatSteps({
          birdHome: fixture.birdHome,
          onBaselineRows: (rows) => {
            baselineRowsAtFirstChat = rows;
          },
        }),
      },
    });
    expect(result.timedOut).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    expect(result.chatRequests).toHaveLength(3);
    expect(
      baselineRowsAtFirstChat.map((row) => {
        return row["type"];
      }),
    ).toEqual(["run", "result", "result"]);
    expect(extractResultExits(baselineRowsAtFirstChat)).toEqual([1, 0]);
    assertRedToGreenWires(result);
    await assertRedToGreenLedgerAndFiles({ fixture, result });
  }, 45_000);

  it("exhausts persistent red with large noisy failure and green check, retaining byte-equal spills and bounded escaped feedback", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "BEFORE\n", "utf8");
    const noisyCommand = makeNoisyFailureCommand();
    const expectedOutput = makeExpectedNoisyOutput();
    const checks = JSON.stringify([
      { id: "noisy", command: noisyCommand },
      { id: "green", command: "test -s status.txt" },
    ]);
    const result = await fixture.runCli({
      args: [
        "--mode",
        "json",
        "--print",
        "--no-session",
        `--magpie-checks=${checks}`,
      ],
      input: "Make the noisy check pass.\n",
      timeoutMs: 45_000,
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("PERSISTENT_RED_CLAIM_1"),
          createTextReplyStep("PERSISTENT_RED_CLAIM_2"),
          createTextReplyStep("PERSISTENT_RED_CLAIM_3"),
        ]),
      },
    });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(3);
    expect(() => {
      return parseJsonLines(result.stdout);
    }).not.toThrow();
    expect(result.stdout).not.toContain("Verification failed:");
    await assertPersistentRedLedger({
      birdHome: fixture.birdHome,
      stderr: result.stderr,
      expectedOutput,
    });
    assertPersistentRedRequests({
      chatRequests: result.chatRequests,
      noisyCommand,
    });
  }, 60_000);

  it.each([
    { label: "empty array", raw: "[]", secret: undefined },
    {
      label: "malformed JSON",
      raw: "{MALFORMED_SECRET_DECLARATION",
      secret: "MALFORMED_SECRET_DECLARATION",
    },
    {
      label: "placeholder command",
      raw: JSON.stringify([{ id: "noop_secret", command: "true" }]),
      secret: "noop_secret",
    },
    {
      label: "assignment-only command",
      raw: JSON.stringify([
        { id: "assign_secret", command: "CHECK_MODE=unit" },
      ]),
      secret: "assign_secret",
    },
    {
      label: "expanded assignment prefix before placeholder",
      raw: JSON.stringify([
        { id: "exp_placeholder_secret", command: "CHECK_MODE=$MODE true" },
      ]),
      secret: "exp_placeholder_secret",
    },
  ])(
    "rejects $label --magpie-checks with zero chat, safe fix example, and no checkpoint",
    async ({ raw, secret }) => {
      const fixture = await createTrackedFixture({ tracked: fixtures });
      const result = await fixture.runCli({
        args: [
          "--mode",
          "json",
          "--print",
          "--no-session",
          `--magpie-checks=${raw}`,
        ],
        input: "Never start chat on invalid checks.\n",
        handlers: { chat: createScriptedChatHandler([]) },
      });
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.chatRequests).toHaveLength(0);
      expect(await listGuardRunDirectories(fixture.birdHome)).toEqual([]);
      expect(() => {
        return parseJsonLines(result.stdout);
      }).not.toThrow();
      expect(result.stderr).toContain(
        "Checks unverified: invalid --magpie-checks",
      );
      expect(result.stderr).toContain(CHECKS_FIX_EXAMPLE);
      if (secret !== undefined) {
        expect(result.stderr).not.toContain(secret);
      }
    },
    30_000,
  );

  it("warns explicitly on omitted checks with ordinary exit while keeping print and JSON stdout clean", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const omittedPrint = await fixture.runCli({
      args: ["--print", "--no-session"],
      input: "Plain print without checks.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("OMITTED_PRINT_ANSWER"),
        ]),
      },
    });
    expect(omittedPrint.code, omittedPrint.stderr).toBe(0);
    expect(omittedPrint.stdout.trim()).toBe("OMITTED_PRINT_ANSWER");
    expect(omittedPrint.stdout).not.toContain("Checks unverified");
    expect(omittedPrint.stderr).toContain(OMITTED_WARNING);
    expect(await listGuardRunDirectories(fixture.birdHome)).toEqual([]);

    const omittedJson = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "JSON print without checks.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("OMITTED_JSON_ANSWER"),
        ]),
      },
    });
    expect(omittedJson.code, omittedJson.stderr).toBe(0);
    expect(() => {
      return parseJsonLines(omittedJson.stdout);
    }).not.toThrow();
    expect(omittedJson.stdout).not.toContain("Checks unverified");
    expect(omittedJson.stderr).toContain(OMITTED_WARNING);
  }, 45_000);

  it("keeps plain print stdout clean and separate from verified stderr", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const verifiedPrint = await fixture.runCli({
      args: [
        "--print",
        "--no-session",
        `--magpie-checks=${JSON.stringify([{ id: "status", command: "grep -qx AFTER status.txt" }])}`,
      ],
      input: "Plain print with passing check.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createTextReplyStep("VERIFIED_PRINT_ANSWER"),
        ]),
      },
    });
    expect(verifiedPrint.code, verifiedPrint.stderr).toBe(0);
    expect(verifiedPrint.stdout.trim()).toBe("VERIFIED_PRINT_ANSWER");
    expect(verifiedPrint.stdout).not.toContain("Verified 1");
    expect(verifiedPrint.stderr).toContain("Verified 1 declared check");
  }, 30_000);

  it("preserves pi last-value and -- flag semantics plus unchanged help and model precedence", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
    const badChecks = JSON.stringify([{ id: "bad", command: "true" }]);
    const goodChecks = JSON.stringify([
      { id: "good", command: "test -s status.txt" },
    ]);
    const repeated = await fixture.runCli({
      args: [
        "--mode",
        "json",
        "--print",
        "--no-session",
        `--magpie-checks=${badChecks}`,
        `--magpie-checks=${goodChecks}`,
      ],
      input: "Use last flag value.\n",
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("LAST_VALUE_OK")]),
      },
    });
    expect(repeated.code, repeated.stderr).toBe(0);
    const runDirs = await listGuardRunDirectories(fixture.birdHome);
    const runRows = await readLedgerRows(runDirs[0] ?? "");
    expect(runRows[0]).toMatchObject({
      type: "run",
      checks: [{ id: "good", command: "test -s status.txt" }],
    });

    const literalArg = `--magpie-checks=${JSON.stringify([{ id: "ignored", command: "grep -qx NEVER status.txt" }])}`;
    const afterDelimiter = await fixture.runCli({
      args: ["--print", "--no-session", "--", literalArg],
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("DELIMITER_OK")]),
      },
    });
    expect(afterDelimiter.code, afterDelimiter.stderr).toBe(0);
    expect(afterDelimiter.stderr).toContain(OMITTED_WARNING);
    expect(
      JSON.stringify(afterDelimiter.chatRequests[0]?.body ?? {}),
    ).toContain("ignored");
    await assertPrecedenceNetworkFree({ fixture, goodChecks });
  }, 60_000);

  it("fails closed as unverified without repair when ledger.jsonl is lost during chat", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "AFTER\n", "utf8");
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
      input: "Verify status while ledger disappears.\n",
      handlers: {
        chat: createScriptedChatHandler([
          async (request) => {
            const runDirs = await listGuardRunDirectories(fixture.birdHome);
            expect(runDirs).toHaveLength(1);
            await unlink(join(runDirs[0] ?? "", "ledger.jsonl"));
            return createTextReplyStep("CLAIMED_PASS_AFTER_LEDGER_LOSS")(
              request,
            );
          },
        ]),
      },
    });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(result.stderr).toContain("Checks unverified:");
    expect(result.stderr).not.toContain("Verified 1");
    expect(() => {
      return parseJsonLines(result.stdout);
    }).not.toThrow();
  }, 30_000);

  it("fails closed as unverified without repair when a zero-exit check mutates the workspace", async () => {
    const fixture = await createTrackedFixture({ tracked: fixtures });
    await writeFile(join(fixture.project, "status.txt"), "BEFORE\n", "utf8");
    const checks = JSON.stringify([
      {
        id: "mutator",
        command:
          "sh -c 'if grep -qx AFTER status.txt; then printf DRIFT > mutated.txt; fi'",
      },
    ]);
    const result = await fixture.runCli({
      args: makeJsonCheckArgsFromChecks(checks),
      input: "Edit status.txt then settle.\n",
      handlers: {
        chat: createScriptedChatHandler([
          createToolCallStep(
            makeEditToolCallFromOptions({
              id: "call_edit_for_mutator",
              path: "status.txt",
              oldText: "BEFORE",
              newText: "AFTER",
            }),
          ),
          createTextReplyStep("DONE_BEFORE_MUTATING_CHECK"),
        ]),
      },
    });
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(2);
    expect(result.stderr).toContain("Checks unverified:");
    expect(result.stderr).not.toContain("Verified 1");
    const ledgerRows = await readLedgerRows(
      (await listGuardRunDirectories(fixture.birdHome))[0] ?? "",
    );
    const results = findResultRows(ledgerRows);
    expect(results[1]?.["exitCode"]).toBe(0);
    expect(results[1]?.["beforeDigest"]).not.toBe(results[1]?.["afterDigest"]);
    expect(findEndRows(ledgerRows)).toEqual([
      expect.objectContaining({ type: "end", verdict: "unverified" }),
    ]);
  }, 30_000);
});
