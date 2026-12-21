import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  isAlwaysCurrent,
  makeBashEventFromCommand,
  makeWriteEventFromPath,
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize display bounds, callback failures, swaps, and UI availability", () => {
  it("blocks targets exceeding display bounds without prompting and fails closed on throwing callbacks", async () => {
    const fixture = await suite.makeFixture();
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const hugeCtx = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(
            join(fixture.outsideDir, "a".repeat(400)),
          ),
          ctx: hugeCtx.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(hugeCtx.confirm).not.toHaveBeenCalled();

    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath("ok.txt"),
          ctx: hugeCtx.ctx,
          remainingMs: () => {
            throw new Error("clock exploded");
          },
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
  });

  it("blocks target swaps to another external file, bash swaps, and post-wait abort or exhaustion", async () => {
    const fixture = await suite.makeFixture();
    const extA = join(fixture.outsideDir, "a.txt");
    const extB = join(fixture.outsideDir, "b.txt");
    const extDir = join(fixture.outsideDir, "dir-a");
    const extDirB = join(fixture.outsideDir, "dir-b");
    await writeFile(extA, "a\n", "utf8");
    await writeFile(extB, "b\n", "utf8");
    await mkdir(extDir, { recursive: true });
    await mkdir(extDirB, { recursive: true });
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });

    const swapToB = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        await rm(extA);
        await symlink(extB, extA);
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(extA),
          ctx: swapToB.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);

    const swapBash = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        await rm(extDir, { recursive: true });
        await symlink(extDirB, extDir);
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand(`rm -rf '${extDir}'`),
          ctx: swapBash.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);

    const abortCtrl = new AbortController();
    const abortMid = createFakeSafetyContext({
      cwd: fixture.cwd,
      signal: abortCtrl.signal,
      confirm: async () => {
        abortCtrl.abort();
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(extB),
          ctx: abortMid.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);

    let timeLeft = 5_000;
    const expireMid = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        timeLeft = 0;
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(extB),
          ctx: expireMid.ctx,
          remainingMs: () => {
            return timeLeft;
          },
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);

    const noUi = createFakeSafetyContext({
      cwd: fixture.cwd,
      hasUI: false,
      confirm: async () => {
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(extB),
          ctx: noUi.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(noUi.confirm).not.toHaveBeenCalled();

    const missingConfirm = createFakeSafetyContext({
      cwd: fixture.cwd,
      omitConfirm: true,
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(extB),
          ctx: missingConfirm.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
  });
});
