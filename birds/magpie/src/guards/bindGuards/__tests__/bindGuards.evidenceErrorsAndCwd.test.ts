import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import { MAGPIE_CHECKS_FIX_EXAMPLE } from "../../evidence/declarations/declarationsHelpers.ts";
import {
  openLedger,
  readEvidence,
} from "../../evidence/ledger/ledgerHelpers.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { WALL_BUDGET_MS } from "../bindGuards.types.ts";
import {
  mustDeclareChecks,
  setupDeclaredRunFixture,
} from "./bindGuardsEvidenceTestHelpers.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
} from "./bindGuardsTestHelpers.ts";

const suite = createGuardSuiteTracker();
afterEach(async () => {
  await suite.cleanupAll();
});

describe("bindGuards evidence errors and baseline cwd gates", () => {
  it("retains invalid state without caching a rejection when readChecks selection is non-serializable", async () => {
    const fixture = await createSafetyTempFixture();
    suite.trackCleanup(fixture.cleanup);
    const launchCwd = await realpath(fixture.cwd);
    const captureSpy = vi.fn(capture);
    const harness = await createGuardTestHarness({
      mode: "print",
      cwd: fixture.cwd,
      bindOverrides: {
        packageDir: fixture.packageDir,
        captureFn: captureSpy,
        readChecks: async () => {
          return {
            selection: {
              kind: "declared",
              // Bypass string typing to trigger runtime JSON.stringify failure.
              checks: [{ id: "unit", command: BigInt(1) as unknown as string }],
              declarationDigest: "a".repeat(64),
            },
            launchCwd,
          };
        },
      },
    });
    suite.trackSession(harness.session);

    await expect(
      harness.ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        harness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    await expect(
      harness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        harness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    expect(captureSpy).not.toHaveBeenCalled();
    expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      harness.ctxHandle.ctx,
    );
    expect(harness.reportSuccess).not.toHaveBeenCalled();
    expect(harness.reportError).toHaveBeenCalledTimes(1);
    expect(harness.reportError.mock.calls[0]?.[0].fix).toContain(
      MAGPIE_CHECKS_FIX_EXAMPLE,
    );
    expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "empty",
      makeLaunchCwd: () => {
        return "";
      },
    },
    {
      label: "NUL-bearing",
      makeLaunchCwd: (cwd: string) => {
        return `${cwd}\0bad`;
      },
    },
  ])(
    "Q3: $label launchCwd with valid checks stays declared and unverified without invalid-flag fix",
    async ({ makeLaunchCwd }) => {
      const fixture = await createSafetyTempFixture();
      suite.trackCleanup(fixture.cleanup);
      const captureSpy = vi.fn(capture);
      const harness = await createGuardTestHarness({
        mode: "print",
        cwd: fixture.cwd,
        bindOverrides: {
          packageDir: fixture.packageDir,
          captureFn: captureSpy,
          readChecks: async () => {
            return {
              selection: mustDeclareChecks([
                { id: "unit", command: "pnpm test" },
              ]),
              launchCwd: makeLaunchCwd(fixture.cwd),
            };
          },
        },
      });
      suite.trackSession(harness.session);

      await harness.ext.emit(
        "session_start",
        { type: "session_start", reason: "startup" },
        harness.ctxHandle.ctx,
      );
      await harness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        harness.ctxHandle.ctx,
      );
      expect(captureSpy).not.toHaveBeenCalled();
      expect(harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

      await harness.ext.emit(
        "agent_settled",
        { type: "agent_settled", aborted: true },
        harness.ctxHandle.ctx,
      );
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      const diagnostic = harness.reportError.mock.calls[0]?.[0];
      expect(diagnostic?.message).not.toContain("invalid --magpie-checks");
      expect(diagnostic?.fix).not.toContain(MAGPIE_CHECKS_FIX_EXAMPLE);
      expect(harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves original before_agent_start wall-time timer across later agent_start", async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "rpc",
      advanceTo: "session_start",
      baselineExits: [0],
      bindOverrides: {
        now: () => {
          return nowMs;
        },
      },
    });
    await run.harness.ext.emit(
      "before_agent_start",
      { type: "before_agent_start" },
      run.harness.ctxHandle.ctx,
    );
    nowMs = 10_000;
    await run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    nowMs = WALL_BUDGET_MS;
    vi.advanceTimersByTime(WALL_BUDGET_MS);
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "wall-time budget exhausted",
    );
  });

  it("catches unexpected runChecks throws inside hooks and settles unverified", async () => {
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        runChecksFn: async () => {
          throw new Error("unexpected check runner crash");
        },
      },
    });
    await expect(
      run.harness.ext.emit(
        "agent_start",
        { type: "agent_start" },
        run.harness.ctxHandle.ctx,
      ),
    ).resolves.toBeUndefined();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });
});

describe("bindGuards live cwd and per-check admission", () => {
  it("prevents checkpoint capture when cwd switches during held ensureWorkspace", async () => {
    const workspaceEntered = createDeferred<void>();
    const workspaceRelease = createDeferred<void>();
    const captureSpy = vi.fn(capture);
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        createWorkspaceFn: async (workspaceOptions) => {
          workspaceEntered.resolve();
          await workspaceRelease.promise;
          return createWorkspace(workspaceOptions);
        },
        captureFn: captureSpy,
      },
    });
    const alienDir = join(run.fixture.outsideDir, "workspace-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await workspaceEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    workspaceRelease.resolve();
    await startPromise;

    expect(captureSpy).not.toHaveBeenCalled();
    expect(run.runChecksSpy).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
  });

  it("prevents openLedger and runChecks when cwd switches during held baseline capture", async () => {
    const captureEntered = createDeferred<void>();
    const captureRelease = createDeferred<Checkpoint>();
    const openLedgerSpy = vi.fn(openLedger);
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        captureFn: async () => {
          captureEntered.resolve();
          return captureRelease.promise;
        },
        openLedgerFn: openLedgerSpy,
      },
    });
    const alienDir = join(run.fixture.outsideDir, "capture-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await captureEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    const realWorkspace = await createWorkspace({
      cwd: run.fixture.cwd,
      packageDir: run.fixture.packageDir,
    });
    captureRelease.resolve(await capture(realWorkspace));
    await startPromise;

    expect(openLedgerSpy).not.toHaveBeenCalled();
    expect(run.runChecksSpy).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);

    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.reportError.mock.calls[0]?.[0].message).toContain(
      "launch working directory",
    );
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
  });

  it("prevents runChecks and aborts unverified when cwd switches during held openLedger", async () => {
    const openEntered = createDeferred<void>();
    const openRelease = createDeferred<void>();
    const opened: Array<Awaited<ReturnType<typeof openLedger>>> = [];
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        openLedgerFn: async (runOptions) => {
          openEntered.resolve();
          await openRelease.promise;
          const ledger = await openLedger(runOptions);
          opened.push(ledger);
          return ledger;
        },
      },
    });
    const alienDir = join(run.fixture.outsideDir, "open-switch-alien");
    await mkdir(alienDir, { recursive: true });

    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await openEntered.promise;
    run.harness.ctxHandle.ctx["cwd"] = alienDir;
    openRelease.resolve();
    await startPromise;

    expect(run.runChecksSpy).not.toHaveBeenCalled();
    expect(run.harness.ctxHandle.abort).toHaveBeenCalledTimes(1);
    await run.harness.ext.emit(
      "agent_settled",
      { type: "agent_settled", aborted: true },
      run.harness.ctxHandle.ctx,
    );
    expect(run.harness.reportSuccess).not.toHaveBeenCalled();
    expect(run.harness.reportError).toHaveBeenCalledTimes(1);
    expect(run.harness.onOneShotFailure).toHaveBeenCalledTimes(1);
    expect((await readEvidence(opened[0]!.ref)).verdict).toBe("unverified");
  });

  it("skips openLedger and runChecks when wall-time expires during held baseline capture", async () => {
    let nowMs = 0;
    const captureEntered = createDeferred<void>();
    const captureRelease = createDeferred<Checkpoint>();
    const openLedgerSpy = vi.fn(openLedger);
    const run = await setupDeclaredRunFixture({
      suite,
      mode: "print",
      advanceTo: "session_start",
      bindOverrides: {
        now: () => {
          return nowMs;
        },
        captureFn: async () => {
          captureEntered.resolve();
          return captureRelease.promise;
        },
        openLedgerFn: openLedgerSpy,
      },
    });
    const startPromise = run.harness.ext.emit(
      "agent_start",
      { type: "agent_start" },
      run.harness.ctxHandle.ctx,
    );
    await captureEntered.promise;
    nowMs = WALL_BUDGET_MS;
    const realWorkspace = await createWorkspace({
      cwd: run.fixture.cwd,
      packageDir: run.fixture.packageDir,
    });
    captureRelease.resolve(await capture(realWorkspace));
    await startPromise;

    expect(openLedgerSpy).not.toHaveBeenCalled();
    expect(run.runChecksSpy).not.toHaveBeenCalled();
  });
});
