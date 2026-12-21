import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

describe("authorize file aliases, pi path semantics, and case sensitivity", () => {
  it("refuses protected symlinks in both directions and dangling links", async () => {
    const fixture = await suite.makeFixture();
    const envFile = join(fixture.cwd, ".env");
    const safeFile = join(fixture.cwd, "safe.txt");
    await writeFile(envFile, "SECRET=1\n", "utf8");
    await writeFile(safeFile, "hello\n", "utf8");

    const linkToEnv = join(fixture.cwd, "innocent-link.txt");
    const envLinkToSafe = join(fixture.cwd, ".env.alias");
    const danglingLink = join(fixture.cwd, "dangling.txt");
    await symlink(envFile, linkToEnv);
    await symlink(safeFile, envLinkToSafe);
    await symlink(join(fixture.cwd, "missing-target.txt"), danglingLink);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    for (const target of [linkToEnv, envLinkToSafe, danglingLink]) {
      const decision = await authorize({
        workspace,
        event: makeWriteEventFromPath(target),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected refuse for ${target}`).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("mirrors pi file arguments while preserving shell literal semantics separately", async () => {
    const fixture = await suite.makeFixture();
    const spaceDir = join(fixture.cwd, "dir name");
    await symlink(fixture.outsideDir, spaceDir);
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return false;
      },
    });

    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath("@.env"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("touch @.env"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);
    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("touch '~/literal.txt'"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);
    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("touch ~/in-child-home.txt"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(confirm).not.toHaveBeenCalled();

    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath("dir\u00A0name/escaped.txt"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    expect(
      (
        await authorize({
          workspace,
          event: makeBashEventFromCommand("touch 'dir\u00A0name/local.txt'"),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(false);

    const fileUrlOutside = pathToFileURL(
      join(fixture.outsideDir, "via-url.txt"),
    ).href;
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(`@${fileUrlOutside}`),
          ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: isAlwaysCurrent,
        })
      ).block,
    ).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("respects host filesystem case aliases", async () => {
    const fixture = await suite.makeFixture({ cwdName: "MixedCaseWorkspace" });
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });

    const upperEnv = await authorize({
      workspace,
      event: makeWriteEventFromPath(".ENV.LOCAL"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(upperEnv.block).toBe(workspace.isCaseInsensitive);
    expect(confirm).not.toHaveBeenCalled();

    if (workspace.isCaseInsensitive) {
      const lowerWsChild = await authorize({
        workspace,
        event: makeWriteEventFromPath(
          join(fixture.root, "mixedcaseworkspace", "ok.txt"),
        ),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(lowerWsChild.block).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
    }
  });

  it("blocks when a target is swapped while waiting for confirmation", async () => {
    const fixture = await suite.makeFixture();
    const externalTarget = join(fixture.outsideDir, "target.txt");
    const envTarget = join(fixture.cwd, ".env");
    await writeFile(externalTarget, "before\n", "utf8");
    await writeFile(envTarget, "SECRET=1\n", "utf8");

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        await rm(externalTarget);
        await symlink(envTarget, externalTarget);
        return true;
      },
    });

    const decision = await authorize({
      workspace,
      event: makeWriteEventFromPath(externalTarget),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decision.block).toBe(true);
  });
});
