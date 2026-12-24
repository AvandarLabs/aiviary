import { describe, expect, it } from "vitest";
import { isPlanningInvocation } from "../../invocationHelpers.ts";
import { buildPlanningHelp, parsePlanningArgs } from "./argsHelpers.ts";

const VALID_RUN_ID = "0123456789abcdef0123456789abcdef";
const VALID_BASELINE_ID = "0123456789abcdef";
const VALID_DIGEST =
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

describe("isPlanningInvocation", () => {
  it("matches only leading --magpie-plan and malformed --magpie-plan= forms", () => {
    expect(isPlanningInvocation(["--magpie-plan"])).toBe(true);
    expect(isPlanningInvocation(["--magpie-plan", "--help"])).toBe(true);
    expect(isPlanningInvocation(["--magpie-plan=bad"])).toBe(true);

    expect(isPlanningInvocation([])).toBe(false);
    expect(isPlanningInvocation(["--", "--magpie-plan"])).toBe(false);
    expect(isPlanningInvocation(["--help", "--magpie-plan"])).toBe(false);
    expect(isPlanningInvocation(["-p", "--magpie-plan"])).toBe(false);
    expect(
      isPlanningInvocation([
        "--mode",
        "rpc",
        "--no-session",
        "--magpie-plan-rpc",
        `${VALID_RUN_ID}.${VALID_BASELINE_ID}`,
      ]),
    ).toBe(false);
    expect(isPlanningInvocation(["--magpie-plan-rpc", "abc"])).toBe(false);
  });
});

describe("buildPlanningHelp", () => {
  it("documents all planning flags, depths, and single gate without em dashes", () => {
    const help = buildPlanningHelp();
    expect(help).toContain("--magpie-plan");
    expect(help).toContain("--goal");
    expect(help).toContain("--depth");
    expect(help).toContain("standard");
    expect(help).toContain("full");
    expect(help).toContain("--magpie-checks");
    expect(help).toContain("--baseline-run");
    expect(help).toContain("--resume");
    expect(help).toContain("--answers");
    expect(help).toContain("--assume-defaults");
    expect(help).toContain("--status");
    expect(help).toContain("--approve");
    expect(help).toContain("--decline");
    expect(help).toContain("--non-interactive");
    expect(help).toContain("--help");
    expect(help).toContain("--version");
    expect(help).not.toContain("\u2014");
  });
});

describe("parsePlanningArgs", () => {
  it("accepts standalone help and version flags", () => {
    expect(parsePlanningArgs(["--help"])).toEqual({ kind: "help" });
    expect(parsePlanningArgs(["-h"])).toEqual({ kind: "help" });
    expect(parsePlanningArgs(["--version"])).toEqual({ kind: "version" });
    expect(parsePlanningArgs(["-v"])).toEqual({ kind: "version" });
  });

  it("rejects non-standalone or duplicated help and version flags", () => {
    const cases: ReadonlyArray<readonly string[]> = [
      ["--help", "--version"],
      ["-h", "-h"],
      ["-v", "-v"],
      ["-hv"],
      ["--help", "--goal", "Reject impossible dates"],
      ["--help", "--non-interactive"],
      ["--version", "--non-interactive"],
      ["--help", "--", "literal"],
      ["--version", "--resume", VALID_RUN_ID],
    ];
    cases.forEach((argv) => {
      const result = parsePlanningArgs(argv);
      expect(result.kind, `argv=${JSON.stringify(argv)}`).toBe("error");
    });
  });

  it("returns new-run requests for valid combinations and literal flag-like goals after --", () => {
    expect(parsePlanningArgs([])).toEqual({
      kind: "new",
      goal: undefined,
      depth: undefined,
      selection: { kind: "omitted" },
      baselineRunId: undefined,
      nonInteractive: false,
    });

    const fullRun = parsePlanningArgs([
      "--goal",
      "Reject impossible dates",
      "--depth",
      "full",
      "--non-interactive",
    ]);
    expect(fullRun).toEqual({
      kind: "new",
      goal: "Reject impossible dates",
      depth: "full",
      selection: { kind: "omitted" },
      baselineRunId: undefined,
      nonInteractive: true,
    });

    const withBaseline = parsePlanningArgs([
      "--goal",
      "Reject impossible dates",
      "--depth",
      "standard",
      '--magpie-checks=[{"id":"dates","command":"pnpm test dates"}]',
      "--baseline-run",
      VALID_BASELINE_ID,
    ]);
    expect(withBaseline.kind).toBe("new");
    if (withBaseline.kind === "new") {
      expect(withBaseline.depth).toBe("standard");
      expect(withBaseline.selection.kind).toBe("declared");
      expect(withBaseline.baselineRunId).toBe(VALID_BASELINE_ID);
    }

    const literalCases = [
      "--help",
      "--version",
      "--approve",
      "-a",
      "--model",
      "--resume",
      "--",
    ];
    literalCases.forEach((literalGoal) => {
      const parsed = parsePlanningArgs(["--", literalGoal]);
      expect(parsed).toEqual({
        kind: "new",
        goal: literalGoal,
        depth: undefined,
        selection: { kind: "omitted" },
        baselineRunId: undefined,
        nonInteractive: false,
      });
    });
  });

  it("returns resume requests for each valid resume action with optional --non-interactive", () => {
    expect(parsePlanningArgs(["--resume", VALID_RUN_ID])).toEqual({
      kind: "resume",
      runId: VALID_RUN_ID,
      action: { kind: "continue" },
      nonInteractive: false,
    });

    expect(
      parsePlanningArgs([
        "--resume",
        VALID_RUN_ID,
        "--answers",
        '{"Q1":"B","Q2":"dismiss"}',
      ]),
    ).toEqual({
      kind: "resume",
      runId: VALID_RUN_ID,
      action: { kind: "answers", rawAnswers: '{"Q1":"B","Q2":"dismiss"}' },
      nonInteractive: false,
    });

    expect(
      parsePlanningArgs([
        "--resume",
        VALID_RUN_ID,
        "--assume-defaults",
        "--non-interactive",
      ]),
    ).toEqual({
      kind: "resume",
      runId: VALID_RUN_ID,
      action: { kind: "assume-defaults" },
      nonInteractive: true,
    });

    expect(parsePlanningArgs(["--resume", VALID_RUN_ID, "--status"])).toEqual({
      kind: "resume",
      runId: VALID_RUN_ID,
      action: { kind: "status" },
      nonInteractive: false,
    });

    expect(
      parsePlanningArgs(["--resume", VALID_RUN_ID, "--approve", VALID_DIGEST]),
    ).toEqual({
      kind: "resume",
      runId: VALID_RUN_ID,
      action: { kind: "approve", digest: VALID_DIGEST },
      nonInteractive: false,
    });

    expect(parsePlanningArgs(["--resume", VALID_RUN_ID, "--decline"])).toEqual({
      kind: "resume",
      runId: VALID_RUN_ID,
      action: { kind: "decline" },
      nonInteractive: false,
    });
  });

  it("rejects unknown flags, pi overrides, generic approval, and duplicates", () => {
    const invalidCases: ReadonlyArray<readonly string[]> = [
      ["--magpie-plan"],
      ["--magpie-plan=1"],
      ["--model", "ollama/other"],
      ["--models", "other"],
      ["--provider", "openai"],
      ["--skill", "./SKILL.md"],
      ["-e", "../__tests__/ext.ts"],
      ["--extension", "../__tests__/ext.ts"],
      ["--agent-dir", "/tmp/x"],
      ["--session-dir", "/tmp/x"],
      ["--api-key", "secret"],
      ["--system-prompt", "override"],
      ["--append-system-prompt", "override"],
      ["--pi-help"],
      ["--mode", "rpc"],
      ["--no-session"],
      ["--magpie-plan-rpc", `${VALID_RUN_ID}.${VALID_BASELINE_ID}`],
      ["-p", "hi"],
      ["-a"],
      ["--approve"],
      ["--approve", "true"],
      ["--approve", VALID_DIGEST],
      ["--goal", "Fix dates", "--approve", VALID_DIGEST],
      ["--resume", VALID_RUN_ID, "--approve"],
      ["--resume", VALID_RUN_ID, "--approve", "not-a-digest"],
      ["--resume", VALID_RUN_ID, "--approve", VALID_DIGEST.toUpperCase()],
      [
        "--resume",
        VALID_RUN_ID,
        "--answers",
        '{"Q1":"A"}',
        "--approve",
        VALID_DIGEST,
      ],
      [
        "--resume",
        VALID_RUN_ID,
        "--assume-defaults",
        "--approve",
        VALID_DIGEST,
      ],
      ["--goal", "a", "--goal", "b"],
      ["--depth", "full", "--depth", "standard"],
      ["--non-interactive", "--non-interactive"],
      ["--resume", VALID_RUN_ID, "--resume", VALID_RUN_ID],
      ["--resume", VALID_RUN_ID, "--status", "--status"],
    ];
    invalidCases.forEach((argv) => {
      const result = parsePlanningArgs(argv);
      expect(result.kind, `argv=${JSON.stringify(argv)}`).toBe("error");
    });
  });

  it("rejects conflicting modes, bad positionals, malformed values, and orphan flags", () => {
    const invalidCases: ReadonlyArray<readonly string[]> = [
      ["bare positional goal"],
      ["--"],
      ["--", "one", "two"],
      ["--goal", "one", "--", "two"],
      ["--goal", "   "],
      ["--goal", "a".repeat(2049)],
      ["--goal", "bad-\uD800-surrogate"],
      ["--depth", "quick"],
      ["--depth", "FULL"],
      ["--baseline-run", VALID_BASELINE_ID],
      ["--magpie-checks", "[]", "--goal", "Fix dates"],
      [
        "--magpie-checks",
        '[{"id":"dates","command":"echo ok"}]',
        "--goal",
        "Fix dates",
      ],
      [
        "--magpie-checks",
        '[{"id":"dates","command":"pnpm test dates"}]',
        "--baseline-run",
        "../escape",
        "--goal",
        "Fix dates",
      ],
      ["--resume", "short"],
      ["--resume", VALID_RUN_ID.toUpperCase()],
      ["--resume", `../${VALID_RUN_ID}`],
      ["--resume", VALID_RUN_ID, "--goal", "nope"],
      ["--resume", VALID_RUN_ID, "--depth", "full"],
      ["--resume", VALID_RUN_ID, "--", "nope"],
      [
        "--resume",
        VALID_RUN_ID,
        "--magpie-checks",
        '[{"id":"dates","command":"pnpm test dates"}]',
      ],
      ["--resume", VALID_RUN_ID, "--baseline-run", VALID_BASELINE_ID],
      [
        "--resume",
        VALID_RUN_ID,
        "--answers",
        '{"Q1":"A"}',
        "--assume-defaults",
      ],
      ["--resume", VALID_RUN_ID, "--status", "--decline"],
      ["--resume", VALID_RUN_ID, "--approve", VALID_DIGEST, "--decline"],
      ["--answers", '{"Q1":"A"}'],
      ["--assume-defaults"],
      ["--status"],
      ["--decline"],
      ["--resume", VALID_RUN_ID, "--answers", "{}"],
      ["--resume", VALID_RUN_ID, "--answers", '{"Q1":"A","Q1":"B"}'],
      ["--resume", VALID_RUN_ID, "--answers", '{"Q1":123}'],
      ["--resume", VALID_RUN_ID, "--answers", "not-json"],
    ];
    invalidCases.forEach((argv) => {
      const result = parsePlanningArgs(argv);
      expect(result.kind, `argv=${JSON.stringify(argv)}`).toBe("error");
    });
  });
});
