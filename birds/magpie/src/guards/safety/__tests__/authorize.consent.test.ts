import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { formatConfirmPrompt } from "../safetyConfirmHelpers.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  isAlwaysCurrent,
  makeBashEventFromCommand,
  makeWriteEventFromPath,
  type SafetyTempFixture,
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

async function _createConsentFixture(): Promise<{
  fixture: SafetyTempFixture;
  externalFile: string;
  workspace: Awaited<ReturnType<typeof createWorkspace>>;
}> {
  const fixture = await suite.makeFixture();
  const externalFile = join(fixture.outsideDir, "out.txt");
  const workspace = await createWorkspace({
    cwd: fixture.cwd,
    packageDir: fixture.packageDir,
  });
  return { fixture, externalFile, workspace };
}

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize compound consent and dialog contracts", () => {
  it("refuses compound bash before asking for consent when any action is refused", async () => {
    const fixture = await suite.makeFixture();
    await mkdir(join(fixture.cwd, "old dir"), { recursive: true });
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

    const decision = await authorize({
      workspace,
      event: makeBashEventFromCommand(
        "sudo /bin/rm -rf 'old dir' && printf x > .env.local",
      ),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(decision.block).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("requires separate approvals per destructive operation and blocks when second is declined", async () => {
    const fixture = await suite.makeFixture();
    await mkdir(join(fixture.cwd, "dir1"), { recursive: true });
    await mkdir(join(fixture.cwd, "dir2"), { recursive: true });
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    let calls = 0;
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        calls += 1;
        return calls === 1;
      },
    });

    const decision = await authorize({
      workspace,
      event: makeBashEventFromCommand("rm -rf dir1 && rm -rf dir2"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(decision.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("caps rpc confirm timeout, forwards abort signal, and never caches prior approvals", async () => {
    const { fixture, externalFile, workspace } = await _createConsentFixture();
    const controller = new AbortController();
    const rpc = createFakeSafetyContext({
      cwd: fixture.cwd,
      mode: "rpc",
      hasUI: true,
      signal: controller.signal,
      confirm: async () => {
        return true;
      },
    });
    const first = await authorize({
      workspace,
      event: makeWriteEventFromPath(externalFile),
      ctx: rpc.ctx,
      remainingMs: () => {
        return 900_000;
      },
      isCurrent: isAlwaysCurrent,
    });
    expect(first.block).toBe(false);
    expect(rpc.confirm).toHaveBeenCalledWith(
      expect.stringContaining("write"),
      expect.stringContaining(externalFile),
      { signal: controller.signal, timeout: 60_000 },
    );

    const second = await authorize({
      workspace,
      event: makeWriteEventFromPath(externalFile),
      ctx: rpc.ctx,
      remainingMs: () => {
        return 12_500;
      },
      isCurrent: isAlwaysCurrent,
    });
    expect(second.block).toBe(false);
    expect(rpc.confirm).toHaveBeenCalledTimes(2);
    expect(rpc.confirm).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(String),
      { signal: controller.signal, timeout: 12_500 },
    );
  });

  it("denies headless print and json modes without prompting even when hasUI is true", async () => {
    const { fixture, externalFile, workspace } = await _createConsentFixture();
    for (const mode of ["print", "json"] as const) {
      const headless = createFakeSafetyContext({
        cwd: fixture.cwd,
        mode,
        hasUI: true,
        confirm: async () => {
          return true;
        },
      });
      const decision = await authorize({
        workspace,
        event: makeWriteEventFromPath(externalFile),
        ctx: headless.ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block).toBe(true);
      expect(headless.confirm).not.toHaveBeenCalled();
    }
  });

  it("blocks non-boolean truthy confirm results, throwing dialogs, and stale sessions", async () => {
    const { fixture, externalFile, workspace } = await _createConsentFixture();
    const truthyNonBool = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return "true";
      },
    });
    const throwingConfirm = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        throw new Error("dialog crashed");
      },
    });
    for (const ctx of [truthyNonBool.ctx, throwingConfirm.ctx]) {
      expect(
        (
          await authorize({
            workspace,
            event: makeWriteEventFromPath(externalFile),
            ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
      ).toBe(true);
    }

    let current = true;
    const staleSession = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        current = false;
        return true;
      },
    });
    expect(
      (
        await authorize({
          workspace,
          event: makeWriteEventFromPath(externalFile),
          ctx: staleSession.ctx,
          remainingMs: getSixtySecondsMs,
          isCurrent: () => {
            return current;
          },
        })
      ).block,
    ).toBe(true);
  });

  it("escapes control, bidi, and trailing whitespace characters distinctly in confirmation dialogs", async () => {
    const { fixture, workspace } = await _createConsentFixture();
    const escapeCheck = createFakeSafetyContext({
      cwd: fixture.cwd,
      confirm: async () => {
        return true;
      },
    });
    const controlTarget = join(
      fixture.outsideDir,
      "bad\x1b[31m\n\u202Ename.txt",
    );
    await authorize({
      workspace,
      event: makeWriteEventFromPath(controlTarget),
      ctx: escapeCheck.ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    const shownMessage = String(escapeCheck.confirm.mock.calls[0]?.[1] ?? "");
    expect(shownMessage).not.toContain("\x1b");
    expect(shownMessage).not.toContain("\u202E");
    expect(shownMessage).toContain("\\x1b");
    expect(shownMessage).toContain("\\u202e");

    escapeCheck.confirm.mockClear();
    const plainTarget = join(fixture.outsideDir, "tricky.txt");
    for (const targetPath of [
      plainTarget,
      `${plainTarget}\n`,
      `${plainTarget}\t`,
      `${plainTarget} `,
    ]) {
      expect(
        (
          await authorize({
            workspace,
            event: makeWriteEventFromPath(targetPath),
            ctx: escapeCheck.ctx,
            remainingMs: getSixtySecondsMs,
            isCurrent: isAlwaysCurrent,
          })
        ).block,
      ).toBe(false);
    }
    const shownPlain = String(escapeCheck.confirm.mock.calls[0]?.[1] ?? "");
    expect(String(escapeCheck.confirm.mock.calls[1]?.[1] ?? "")).toContain(
      "tricky.txt\\n",
    );
    expect(String(escapeCheck.confirm.mock.calls[2]?.[1] ?? "")).toContain(
      "tricky.txt\\t",
    );
    expect(String(escapeCheck.confirm.mock.calls[3]?.[1] ?? "")).toContain(
      "tricky.txt\\x20",
    );
    expect(String(escapeCheck.confirm.mock.calls[3]?.[1] ?? "")).not.toBe(
      shownPlain,
    );

    const pairs: Array<[string, string]> = [
      ["/tmp/outside/file\nname", "/tmp/outside/file\\nname"],
      ["/tmp/outside/file\x1bname", "/tmp/outside/file\\x1bname"],
      ["/tmp/outside/file\u202ename", "/tmp/outside/file\\u202ename"],
      ["/tmp/outside/file ", "/tmp/outside/file\\x20"],
    ];
    pairs.forEach(([control, literal]) => {
      const controlPrompt = formatConfirmPrompt({
        action: "write outside workspace",
        target: control,
      });
      const literalPrompt = formatConfirmPrompt({
        action: "write outside workspace",
        target: literal,
      });
      expect(controlPrompt.ok).toBe(true);
      expect(literalPrompt.ok).toBe(true);
      if (controlPrompt.ok && literalPrompt.ok) {
        expect(literalPrompt.message).not.toBe(controlPrompt.message);
      }
    });
    expect(
      formatConfirmPrompt({
        action: "write outside workspace",
        target: "  \n\t  ",
      }).ok,
    ).toBe(false);
    expect(
      formatConfirmPrompt({
        action: "write outside workspace",
        target: `/tmp/${"\\".repeat(200)}`,
      }).ok,
    ).toBe(false);
  });
});
