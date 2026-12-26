import { afterEach, describe, expect, it } from "vitest";
import magpieModelLock from "../../extensions/magpieModelLock.ts";
import type { BuildStatus } from "../delivery/buildChild/buildChild.types.ts";
import {
  MAGPIE_BUILD_RPC_FLAG,
  buildBuildChildArgvSuffix,
} from "../delivery/buildChild/buildChildArgvHelpers/buildChildArgvHelpers.ts";
import {
  MAGPIE_BUILD_STATUS_KEY,
  parseBuildStatusText,
} from "../delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
  createBuildStep,
  seedBuildFolder,
  writeStepFixture,
} from "../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import { createWorkspace } from "../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { MAGPIE_PLAN_RPC_FLAG } from "../planning/readPolicy/readPolicyArgvHelpers.ts";
import { assertLatchedChatBlocked } from "./mainLockCoreTestHelpers.ts";
import {
  PLAN_LOCK_SUFFIX,
  PLAN_LOCK_TOKEN,
  createPlanningLockContext,
  createPlanningLockMockPi,
  seedPlanningLockFixture,
  withLockEnvironment,
  type PlanningLockFixture,
} from "./mainLockPlanningTestHelpers.ts";

const _BUILD_SUFFIX = buildBuildChildArgvSuffix({
  buildId: BUILD_TEST_ID,
  nonce: BUILD_TEST_NONCE,
});
const _BUILD_FLAGS = {
  [MAGPIE_BUILD_RPC_FLAG]: `${BUILD_TEST_ID}.${BUILD_TEST_NONCE}`,
};

const _fixtures: PlanningLockFixture[] = [];

afterEach(() => {
  _fixtures.splice(0).forEach((fixture) => {
    fixture.cleanup();
  });
});

type LockSession = ReturnType<typeof createPlanningLockMockPi> & {
  context: ReturnType<typeof createPlanningLockContext>;
  emit: (type: string, fields?: Record<string, unknown>) => Promise<unknown>;
  getStatuses: () => BuildStatus[];
};

/** Creates a disposable project and launch layout. */
function _seedFixture(): PlanningLockFixture {
  const fixture = seedPlanningLockFixture();
  _fixtures.push(fixture);
  return fixture;
}

/** Loads the extension into a fake pi, as one session of the child does. */
function _loadLock(
  options: Readonly<{
    fixture: Readonly<PlanningLockFixture>;
    flags?: Readonly<Record<string, unknown>>;
  }>,
): LockSession {
  const { fixture, flags = _BUILD_FLAGS } = options;
  const mock = createPlanningLockMockPi(flags);
  magpieModelLock(mock.pi);
  const context = createPlanningLockContext(fixture);
  return {
    ...mock,
    context,
    emit: async (type, fields = {}) => {
      return mock.handlers.get(type)?.({ type, ...fields }, context.ctx);
    },
    getStatuses: () => {
      return context.setStatus.mock.calls.flatMap((call) => {
        const status = parseBuildStatusText(call[1]);
        return call[0] === MAGPIE_BUILD_STATUS_KEY && status !== undefined
          ? [status]
          : [];
      });
    },
  };
}

/** Asserts that a refused child takes no prompt and reaches no model. */
async function _expectRefused(
  options: Readonly<{
    session: LockSession;
    wireRequests: Array<{ url: string }>;
  }>,
): Promise<void> {
  const { session, wireRequests } = options;
  expect(session.getStatuses()).toEqual([]);
  expect(await session.emit("input", { text: "Go.", source: "rpc" })).toEqual({
    action: "handled",
  });
  await assertLatchedChatBlocked(wireRequests);
  await session.emit("session_shutdown", { reason: "quit" });
}

/** Runs one model turn that asks for a commit and for an edit. */
async function _runModelTurn(
  session: Readonly<LockSession>,
): Promise<{ gitOutcome: unknown; editOutcome: unknown }> {
  await session.emit("before_agent_start");
  await session.emit("agent_start");
  await session.emit("turn_start", { turnIndex: 0, timestamp: 0 });
  const gitOutcome = await session.emit("tool_call", {
    toolCallId: "bash-1",
    toolName: "bash",
    input: { command: "git commit -m x" },
  });
  const editOutcome = await session.emit("tool_call", {
    toolCallId: "write-1",
    toolName: "write",
    input: { path: "src/date.ts", content: "x" },
  });
  await session.emit("turn_end", {
    turnIndex: 0,
    message: { role: "assistant", content: [], stopReason: "stop" },
    toolResults: [],
  });
  await session.emit("agent_settled", { aborted: false });
  return { gitOutcome, editOutcome };
}

describe("magpieModelLock build child", () => {
  it("runs the step from step.json with the build command policy", async () => {
    const fixture = _seedFixture();
    const scope = await createWorkspace(fixture);
    const buildFolder = await seedBuildFolder(scope);
    await writeStepFixture({
      buildFolder,
      step: createBuildStep({ stepNumber: 3 }),
    });
    await withLockEnvironment({
      ...fixture,
      argv: ["node", "pi", "--offline", ..._BUILD_SUFFIX],
      runTest: async () => {
        const session = _loadLock({ fixture });
        expect(session.registerFlag).toHaveBeenCalledWith(
          MAGPIE_BUILD_RPC_FLAG,
          expect.objectContaining({ type: "string" }),
        );
        expect(session.registerTool).not.toHaveBeenCalled();
        await session.emit("session_start", { reason: "startup" });

        const { gitOutcome, editOutcome } = await _runModelTurn(session);

        expect(gitOutcome).toMatchObject({
          block: true,
          reason: expect.stringContaining("Magpie handles Git and publishing"),
        });
        expect(editOutcome).toBeUndefined();
        const shared = {
          buildId: BUILD_TEST_ID,
          nonce: BUILD_TEST_NONCE,
          cwd: fixture.cwd,
        };
        const guardRunId = expect.stringMatching(/^[0-9a-f]{32}$/);
        expect(session.getStatuses()).toEqual([
          { phase: "ready", ...shared },
          { phase: "snapshot", ...shared, stepNumber: 3, guardRunId },
          {
            phase: "settled",
            ...shared,
            stepNumber: 3,
            outcome: "omitted",
            guardRunId,
          },
        ]);
        await session.emit("session_shutdown", { reason: "quit" });
      },
    });
  });

  it("refuses to switch or replace its session", async () => {
    const fixture = _seedFixture();
    await withLockEnvironment({
      ...fixture,
      argv: ["node", "pi", ..._BUILD_SUFFIX],
      runTest: async (wireRequests) => {
        const first = _loadLock({ fixture });
        await first.emit("session_start", { reason: "startup" });
        expect(first.getStatuses()).toHaveLength(1);
        expect(
          await first.emit("session_before_switch", { reason: "new" }),
        ).toEqual({ cancel: true });
        await first.emit("session_shutdown", { reason: "reload" });

        const second = _loadLock({ fixture });
        await second.emit("session_start", { reason: "reload" });

        await _expectRefused({ session: second, wireRequests });
      },
    });
  });

  it("does not become an ordinary session when a reload loses its arguments", async () => {
    const fixture = _seedFixture();
    await withLockEnvironment({
      ...fixture,
      argv: ["node", "pi", ..._BUILD_SUFFIX],
      runTest: async (wireRequests) => {
        const first = _loadLock({ fixture });
        await first.emit("session_start", { reason: "startup" });
        await first.emit("session_shutdown", { reason: "reload" });
        process.argv = ["node", "pi", "--mode", "rpc", "--no-session"];

        const second = _loadLock({ fixture, flags: {} });
        await second.emit("session_start", { reason: "reload" });

        await _expectRefused({ session: second, wireRequests });
      },
    });
  });

  it.each([
    { name: "no build flag", flags: {} },
    {
      name: "another token",
      flags: {
        [MAGPIE_BUILD_RPC_FLAG]: `${"0".repeat(32)}.${BUILD_TEST_NONCE}`,
      },
    },
    { name: "checks", flags: { ..._BUILD_FLAGS, "magpie-checks": "[]" } },
    {
      name: "a planning token",
      flags: { ..._BUILD_FLAGS, [MAGPIE_PLAN_RPC_FLAG]: PLAN_LOCK_TOKEN },
    },
  ])("refuses a launch when pi parsed $name", async ({ flags }) => {
    const fixture = _seedFixture();
    await withLockEnvironment({
      ...fixture,
      argv: ["node", "pi", ..._BUILD_SUFFIX],
      runTest: async (wireRequests) => {
        const session = _loadLock({ fixture, flags });
        await session.emit("session_start", { reason: "startup" });
        await _expectRefused({ session, wireRequests });
      },
    });
  });

  it.each([
    {
      name: "--magpie-checks",
      argv: ["--magpie-checks", "[]", ..._BUILD_SUFFIX],
    },
    { name: "planning first", argv: [...PLAN_LOCK_SUFFIX, ..._BUILD_SUFFIX] },
    { name: "planning last", argv: [..._BUILD_SUFFIX, ...PLAN_LOCK_SUFFIX] },
    { name: "a malformed token", argv: [..._BUILD_SUFFIX.slice(0, -1), "x.y"] },
    { name: "a saved session", argv: ["--continue", ..._BUILD_SUFFIX] },
  ])("refuses arguments with $name", async ({ argv }) => {
    const fixture = _seedFixture();
    await withLockEnvironment({
      ...fixture,
      argv: ["node", "pi", ...argv],
      runTest: async (wireRequests) => {
        const session = _loadLock({ fixture });
        await session.emit("session_start", { reason: "startup" });
        await _expectRefused({ session, wireRequests });
      },
    });
  });
});
