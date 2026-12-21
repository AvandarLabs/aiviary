import { link, mkdir, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { authorize } from "../authorize.ts";
import { createWorkspace } from "../workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createFakeSafetyContext,
  createSafetySuiteCleanup,
  getSixtySecondsMs,
  initTestGitRepo,
  isAlwaysCurrent,
  makeEditEventFromPath,
  makeWriteEventFromPath,
} from "./safetyTestHelpers.ts";

const suite = createSafetySuiteCleanup();

afterEach(async () => {
  await suite.cleanupAll();
});

describe("authorize file target boundaries and protections", () => {
  it("refuses root, workspace root, bird home, Git metadata, and sensitive components", async () => {
    const fixture = await suite.makeFixture();
    await initTestGitRepo(fixture.cwd);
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
    const fsRoot = parse(fixture.cwd).root;
    const refusedPaths = [
      fsRoot,
      ".",
      fixture.cwd,
      join(fixture.birdHome, "agent", "settings.json"),
      "~",
      "~/secret.txt",
      ".git/config",
      ".ssh/authorized_keys",
      "nested/.gnupg/secring.gpg",
      "sub/.aws/credentials",
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "file://evil.example/secret",
    ];

    for (const targetPath of refusedPaths) {
      const decision = await authorize({
        workspace,
        event: makeWriteEventFromPath(targetPath),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected refuse for ${targetPath}`).toBe(true);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("allows routine writes, rewrites, unread edits, non-mutating tools, and dotfile siblings", async () => {
    const fixture = await suite.makeFixture();
    const existing = join(fixture.cwd, "existing.txt");
    await writeFile(existing, "old\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({ cwd: fixture.cwd });

    const readEvent: ToolCallEvent = {
      type: "tool_call",
      toolCallId: "tc-read-1",
      toolName: "read",
      input: { path: ".env" },
    };
    const readDecision = await authorize({
      workspace,
      event: readEvent,
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(readDecision).toEqual({ block: false });

    const existingWrite = await authorize({
      workspace,
      event: makeWriteEventFromPath("existing.txt"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(existingWrite).toMatchObject({
      block: false,
      target: { path: existing, exists: true },
    });
    if (!existingWrite.block) {
      expect(typeof existingWrite.revalidate).toBe("function");
      expect(await existingWrite.revalidate?.()).toEqual({ ok: true });
    }

    const newChild = await authorize({
      workspace,
      event: makeWriteEventFromPath("nested/new-file.txt"),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(newChild).toMatchObject({
      block: false,
      target: {
        path: join(fixture.cwd, "nested", "new-file.txt"),
        exists: false,
      },
    });
    if (!newChild.block) {
      expect(await newChild.revalidate?.()).toEqual({ ok: true });
    }

    for (const allowedPath of [
      ".gitignore",
      ".github/ci.yml",
      ".envrc",
      "my.env",
    ]) {
      const decision = await authorize({
        workspace,
        event: makeEditEventFromPath(allowedPath),
        ctx,
        remainingMs: getSixtySecondsMs,
        isCurrent: isAlwaysCurrent,
      });
      expect(decision.block, `expected allow for ${allowedPath}`).toBe(false);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it("confirms subdirectory cwd vs enclosing repo and prefix sibling paths", async () => {
    const fixture = await suite.makeFixture();
    const repoDir = join(fixture.root, "repo");
    const subCwd = join(repoDir, "packages", "app");
    const siblingPkg = join(repoDir, "packages", "other");
    const prefixSibling = join(repoDir, "packages", "app-extra");
    await initTestGitRepo(repoDir);
    await Promise.all([
      mkdir(subCwd, { recursive: true }),
      mkdir(siblingPkg, { recursive: true }),
      mkdir(prefixSibling, { recursive: true }),
    ]);

    const workspace = await createWorkspace({
      cwd: subCwd,
      packageDir: fixture.packageDir,
    });
    const { ctx, confirm } = createFakeSafetyContext({
      cwd: subCwd,
      confirm: async () => {
        return true;
      },
    });

    const siblingDecision = await authorize({
      workspace,
      event: makeWriteEventFromPath(join(siblingPkg, "file.ts")),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(siblingDecision.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);

    const prefixDecision = await authorize({
      workspace,
      event: makeWriteEventFromPath(join(prefixSibling, "file.ts")),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(prefixDecision.block).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);

    const repoGitDecision = await authorize({
      workspace,
      event: makeWriteEventFromPath(join(repoDir, ".git", "HEAD")),
      ctx,
      remainingMs: getSixtySecondsMs,
      isCurrent: isAlwaysCurrent,
    });
    expect(repoGitDecision.block).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("refuses hard-link aliases when mutating regular files", async () => {
    const fixture = await suite.makeFixture();
    const safeFile = join(fixture.cwd, "safe.txt");
    await writeFile(safeFile, "hello\n", "utf8");
    const hardLink = join(fixture.cwd, "hardlink.txt");
    await link(safeFile, hardLink);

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

    for (const target of [hardLink, safeFile]) {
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
});
