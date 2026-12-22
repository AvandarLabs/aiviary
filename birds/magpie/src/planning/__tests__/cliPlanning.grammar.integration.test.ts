import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeTrackedFixtures,
  createScriptedChatHandler,
  createTextReplyStep,
  createTrackedFixture,
} from "../../guards/__tests__/cliGuardsHelpers.ts";
import {
  cliPlanningFixtures,
  seedDatesProject,
} from "./cliPlanningTestHelpers.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTrackedFixtures(cliPlanningFixtures);
});

describe("magpie --magpie-plan offline CLI grammar integration", () => {
  it("makes zero requests and never waits on stdin for help, version, and bad grammar", async () => {
    const fixture = await createTrackedFixture({
      tracked: cliPlanningFixtures,
    });
    await seedDatesProject(fixture.project);

    const helpResult = await fixture.runCli({
      args: ["--magpie-plan", "--help"],
      ollamaUnavailable: true,
    });
    expect(helpResult.timedOut).toBe(false);
    expect(helpResult.code).toBe(0);
    expect(helpResult.stdout).toContain("--magpie-plan");
    expect(helpResult.requests).toHaveLength(0);
    expect(helpResult.spawns).toHaveLength(0);

    const versionResult = await fixture.runCli({
      args: ["--magpie-plan", "--version"],
      ollamaUnavailable: true,
    });
    expect(versionResult.timedOut).toBe(false);
    expect(versionResult.code).toBe(0);
    expect(versionResult.stdout).toMatch(/^magpie \d+\.\d+\.\d+/);
    expect(versionResult.requests).toHaveLength(0);
    expect(versionResult.spawns).toHaveLength(0);

    const missingGoal = await fixture.runCli({
      args: ["--magpie-plan"],
      ollamaUnavailable: true,
    });
    expect(missingGoal.timedOut).toBe(false);
    expect(missingGoal.code).not.toBe(0);
    expect(missingGoal.stdout).toBe("");
    expect(missingGoal.stderr).toContain("--goal");
    expect(missingGoal.requests).toHaveLength(0);
    expect(missingGoal.spawns).toHaveLength(0);

    const badInvocations: ReadonlyArray<readonly string[]> = [
      ["--magpie-plan=bad"],
      ["--magpie-plan", "--magpie-plan"],
      ["--magpie-plan", "--model", "ollama/other"],
      ["--magpie-plan", "-a"],
      ["--magpie-plan", "--approve"],
      ["--magpie-plan", "--goal", "Fix dates", "--approve", "a".repeat(64)],
      ["--magpie-plan", "--unknown-flag"],
      ["--magpie-plan", "--baseline-run", "0123456789abcdef"],
    ];
    await badInvocations.reduce<Promise<void>>(async (chain, args) => {
      await chain;
      const bad = await fixture.runCli({ args, ollamaUnavailable: true });
      expect(bad.timedOut, `args=${JSON.stringify(args)}`).toBe(false);
      expect(bad.code, `args=${JSON.stringify(args)}`).not.toBe(0);
      expect(bad.stdout, `args=${JSON.stringify(args)}`).toBe("");
      expect(bad.requests, `args=${JSON.stringify(args)}`).toHaveLength(0);
      expect(bad.spawns, `args=${JSON.stringify(args)}`).toHaveLength(0);
    }, Promise.resolve());

    // Single-escape ANSI bytes in unknown option errors without double slashes.
    const ansiFlag = await fixture.runCli({
      args: ["--magpie-plan", "--bad\x1b[31mred"],
      ollamaUnavailable: true,
    });
    expect(ansiFlag.code).not.toBe(0);
    expect(ansiFlag.stdout).toBe("");
    expect(ansiFlag.stderr).not.toContain("\x1b[31m");
    expect(ansiFlag.stderr).toContain("\\x1b[31m");
    expect(ansiFlag.stderr).not.toContain("\\\\x1b[31m");

    // Ordinary bird help and non-leading `-- --magpie-plan` stay on runBird.
    const ordinaryHelp = await fixture.runCli({
      args: ["--help"],
      ollamaUnavailable: true,
    });
    expect(ordinaryHelp.code).toBe(0);
    expect(ordinaryHelp.stdout).toContain("MAGPIE_HOME");
    expect(ordinaryHelp.stdout).not.toContain("--baseline-run");
    expect(ordinaryHelp.requests).toHaveLength(0);

    const ordinaryPrompt = await fixture.runCli({
      args: [
        "--no-session",
        "--mode",
        "json",
        "--print",
        "--",
        "--magpie-plan",
      ],
      handlers: {
        chat: createScriptedChatHandler([createTextReplyStep("ORDINARY_OK")]),
      },
    });
    expect(ordinaryPrompt.code, ordinaryPrompt.stderr).toBe(0);
    expect(ordinaryPrompt.chatRequests).toHaveLength(1);
    expect(ordinaryPrompt.stdout).toContain("ORDINARY_OK");
  }, 30_000);
});
