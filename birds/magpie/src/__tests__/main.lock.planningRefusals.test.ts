import { describe, expect, it } from "vitest";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import { assertLatchedChatBlocked } from "./mainLockCoreTestHelpers.ts";
import { MAGPIE_PLAN_RPC_FLAG } from "../planning/readPolicy/readPolicyArgvHelpers.ts";
import {
  PLAN_LOCK_SUFFIX,
  PLAN_LOCK_TOKEN,
  createPlanningLockContext,
  createPlanningLockMockPi,
  extractPlanStatusPayloads,
  seedPlanningLockFixture,
  withLockEnvironment,
} from "./mainLockPlanningTestHelpers.ts";

describe("magpieModelLock planning RPC refusals", () => {
  it("refuses missing/malformed planning values, mixed check mode, and wrong cwd or mode without ready signal or coding fallback", async () => {
    const fixture = seedPlanningLockFixture();
    const cases: Array<{
      label: string;
      argv: string[];
      flags: Record<string, unknown>;
      cwd: string;
      mode: "rpc" | "tui" | "print" | "json";
    }> = [
      {
        label: "missing value",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
        ],
        flags: {},
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "malformed value",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          "not-valid",
        ],
        flags: { "magpie-plan-rpc": "not-valid" },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "equals syntax instead of fixed suffix",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          `--magpie-plan-rpc=${PLAN_LOCK_TOKEN}`,
        ],
        flags: { "magpie-plan-rpc": PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "missing --no-session in suffix",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--magpie-plan-rpc",
          PLAN_LOCK_TOKEN,
        ],
        flags: { "magpie-plan-rpc": PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "extra trailing argument after fixed suffix",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          PLAN_LOCK_TOKEN,
          "extra",
        ],
        flags: { "magpie-plan-rpc": PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "mixed check mode in argv",
        argv: [
          "node",
          "pi",
          "--magpie-checks",
          '[{"id":"dates","command":"true"}]',
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          PLAN_LOCK_TOKEN,
        ],
        flags: {
          "magpie-checks": '[{"id":"dates","command":"true"}]',
          "magpie-plan-rpc": PLAN_LOCK_TOKEN,
        },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "mixed check mode via getFlag",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          PLAN_LOCK_TOKEN,
        ],
        flags: {
          "magpie-checks": '[{"id":"dates","command":"true"}]',
          "magpie-plan-rpc": PLAN_LOCK_TOKEN,
        },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "missing getFlag confirmation at session_start",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          PLAN_LOCK_TOKEN,
        ],
        flags: {},
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "wrong cwd",
        argv: [
          "node",
          "pi",
          "--mode",
          "rpc",
          "--no-session",
          "--magpie-plan-rpc",
          PLAN_LOCK_TOKEN,
        ],
        flags: { "magpie-plan-rpc": PLAN_LOCK_TOKEN },
        cwd: fixture.otherCwd,
        mode: "rpc",
      },
      {
        label: "wrong mode",
        argv: ["node", "pi", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "print",
      },
      {
        label: "forbidden --skill prefix flag",
        argv: ["node", "pi", "--skill", "./evil/SKILL.md", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --system-prompt prefix flag",
        argv: [
          "node",
          "pi",
          "--system-prompt",
          "override",
          ...PLAN_LOCK_SUFFIX,
        ],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --session-dir prefix flag",
        argv: ["node", "pi", "--session-dir", "/tmp/s", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --agent-dir prefix flag",
        argv: ["node", "pi", "--agent-dir", "/tmp/a", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --api-key prefix flag",
        argv: ["node", "pi", "--api-key", "secret", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --tools prefix flag",
        argv: ["node", "pi", "--tools", "bash,write", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --export prefix flag",
        argv: ["node", "pi", "--export", "out.html", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --approve prefix flag",
        argv: ["node", "pi", "--approve", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "equals-syntax prefix flag",
        argv: ["node", "pi", "--extension=foo.ts", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --help prefix flag",
        argv: ["node", "pi", "--help", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "forbidden --list-models prefix flag",
        argv: ["node", "pi", "--list-models", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
      {
        label: "unknown short prefix flag",
        argv: ["node", "pi", "-x", ...PLAN_LOCK_SUFFIX],
        flags: { [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
        cwd: fixture.cwd,
        mode: "rpc",
      },
    ];
    try {
      await cases.reduce<Promise<void>>(async (previous, testCase) => {
        await previous;
        await withLockEnvironment(
          {
            argv: testCase.argv,
            cwd: fixture.cwd,
            packageDir: fixture.packageDir,
          },
          async (wireRequests) => {
            const mock = createPlanningLockMockPi(testCase.flags);
            magpieModelLock(mock.pi);
            const ctxHandle = createPlanningLockContext({
              cwd: testCase.cwd,
              sessionDir: fixture.sessionDir,
              mode: testCase.mode,
            });
            await mock.handlers.get("session_start")?.(
              { type: "session_start", reason: "startup" },
              ctxHandle.ctx,
            );
            if (testCase.label === "forbidden --skill prefix flag") {
              const blocked = ctxHandle.setStatus.mock.calls.filter(
                ([key, value]) => {
                  return (
                    key === "magpie-runtime" &&
                    typeof value === "string" &&
                    value.startsWith("blocked ·")
                  );
                },
              );
              expect(blocked).toHaveLength(2);
            }
            expect(
              extractPlanStatusPayloads(ctxHandle.setStatus),
              testCase.label,
            ).toHaveLength(0);
            expect(
              await mock.handlers.get("input")?.(
                { type: "input", text: "goal", source: "rpc" },
                ctxHandle.ctx,
              ),
              testCase.label,
            ).toEqual({ action: "handled" });
            await assertLatchedChatBlocked(wireRequests);
            await mock.handlers.get("session_shutdown")?.(
              { type: "session_shutdown", reason: "quit" },
              ctxHandle.ctx,
            );
          },
        );
      }, Promise.resolve());
    } finally {
      fixture.cleanup();
    }
  });
});
