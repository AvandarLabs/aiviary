import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import type { GitHubContext } from "../handoff.types.ts";
import { readGitHubContext } from "./readGitHubContext.ts";
import {
  createGitHarness,
  type GitHarness,
} from "../__tests__/handoffGitTestHelpers.ts";

const _DEMO = "https://github.com/acme/demo.git";
const _FORK = "git@github.com:me/demo.git";

afterEach(cleanupCheckpointTestFixtures);

/** Adds a remote whose `main` is the current commit. */
async function _addRemote(
  options: Readonly<{ harness: GitHarness; name: string; address: string }>,
): Promise<void> {
  const { harness, name, address } = options;
  const prefix = `refs/remotes/${name}`;
  await harness.git("remote", "add", name, address);
  await harness.git("update-ref", `${prefix}/main`, "HEAD");
  await harness.git("symbolic-ref", `${prefix}/HEAD`, `${prefix}/main`);
}

/** Reads the context with the person's environment. */
async function _read(
  options: Readonly<{
    harness: GitHarness;
    build?: Partial<Pick<BuildRecord, "base" | "remote">>;
  }>,
): Promise<GitHubContext> {
  const { harness, build = {} } = options;
  const { scope, env, readPins } = harness;
  const pins = await readPins();
  return readGitHubContext({ scope, env, build, pins });
}

describe("readGitHubContext", () => {
  it("prefers the asked remote, then the followed, then `origin`", async () => {
    const harness = await createGitHarness();
    expect(await _read({ harness })).toMatchObject({
      hasRepository: true,
      aheadSubjects: [],
    });
    expect((await _read({ harness })).remote).toBeUndefined();

    await _addRemote({ harness, name: "fork", address: _FORK });
    expect(await _read({ harness })).toMatchObject({
      remote: "fork",
      repository: "me/demo",
      base: "main",
    });
    await harness.git("remote", "rename", "fork", "mine");
    await _addRemote({ harness, name: "other", address: _FORK });
    expect((await _read({ harness })).remote).toBeUndefined();
    await _addRemote({ harness, name: "origin", address: _DEMO });
    expect((await _read({ harness })).remote).toBe("origin");
    const { branch } = await harness.readPins();
    await harness.git("config", `branch.${branch}.remote`, ".");
    expect((await _read({ harness })).remote).toBe("origin");
    await harness.git("config", `branch.${branch}.remote`, "mine");
    expect((await _read({ harness })).remote).toBe("mine");
    expect((await _read({ harness, build: { remote: "other" } })).remote).toBe(
      "other",
    );
  });

  it("knows a base only if its commit is there", async () => {
    const harness = await createGitHarness();
    await _addRemote({ harness, name: "origin", address: _DEMO });
    expect(
      (await _read({ harness, build: { base: "develop" } })).base,
    ).toBeUndefined();
    await harness.git("update-ref", "refs/remotes/origin/develop", "HEAD");
    expect((await _read({ harness, build: { base: "develop" } })).base).toBe(
      "develop",
    );
    // Each of these leads to a commit, but GitHub has no branch of that name.
    await harness.git("commit", "--allow-empty", "-m", "Second");
    await harness.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const reads = ["main~1", "main^{commit}", "HEAD"].map((base) => {
      return _read({ harness, build: { base } });
    });
    expect(
      (await Promise.all(reads)).map((context) => {
        return context.base;
      }),
    ).toEqual([undefined, undefined, undefined]);
    await harness.git("symbolic-ref", "-d", "refs/remotes/origin/HEAD");
    expect((await _read({ harness })).base).toBeUndefined();
  });

  it("lists the commits that would come along", async () => {
    const harness = await createGitHarness();
    await _addRemote({ harness, name: "origin", address: _DEMO });
    await harness.git("commit", "--allow-empty", "-m", "First\n\nBody");
    await harness.git("commit", "--allow-empty", "-m", "Second é");
    expect((await _read({ harness })).aheadSubjects).toEqual([
      "Second é",
      "First",
    ]);
  });

  it("shows another push address without its password", async () => {
    const harness = await createGitHarness();
    await _addRemote({ harness, name: "origin", address: _DEMO });
    const setPushAddress = (address: string): Promise<string> => {
      return harness.git("config", "remote.origin.pushurl", address);
    };
    await setPushAddress("git@github.com:acme/demo.git");
    expect((await _read({ harness })).pushAddress).toBeUndefined();
    await setPushAddress("https://me:secret@example.test/demo.git");
    expect((await _read({ harness })).pushAddress).toBe(
      "https://example.test/demo.git",
    );
    await harness.git("config", "--unset", "remote.origin.pushurl");
    // The person's own settings can send a push somewhere else too.
    const configPath = harness.env["GIT_CONFIG_GLOBAL"] ?? "";
    await writeFile(
      configPath,
      '[url "/srv/mirror/"]\n\tpushInsteadOf = https://github.com/\n',
    );
    expect(await _read({ harness })).toMatchObject({
      repository: "acme/demo",
      pushAddress: "/srv/mirror/acme/demo.git",
    });
  });

  it("knows a fork only if no push can reach the repository", async () => {
    const harness = await createGitHarness();
    await _addRemote({ harness, name: "origin", address: _DEMO });
    const setPushAddress = (
      action: "--replace-all" | "--add",
      address: string,
    ): Promise<string> => {
      return harness.git("config", action, "remote.origin.pushurl", address);
    };
    await setPushAddress("--add", _FORK);
    expect(await _read({ harness })).toMatchObject({
      repository: "acme/demo",
      pushAddress: _FORK,
      isPushedToFork: true,
    });
    await setPushAddress("--add", _DEMO);
    expect((await _read({ harness })).isPushedToFork).toBeUndefined();
    // Nobody can tell where an alias from the SSH settings leads.
    await setPushAddress("--replace-all", "work:acme/demo.git");
    const context = await _read({ harness });
    expect(context.pushAddress).toBe("work:acme/demo.git");
    expect(context.isPushedToFork).toBeUndefined();
  });

  it("has no branch while detached", async () => {
    const harness = await createGitHarness();
    await harness.git("checkout", "--quiet", "--detach");
    expect((await _read({ harness })).branch).toBeUndefined();
  });

  it("finds `gh` without running it, and never in a relative folder", async () => {
    const harness = await createGitHarness();
    const { root, scope, env, readPins } = harness;
    const folder = join(root, "bin");
    const path = join(folder, "gh");
    const startedPath = join(root, "started");
    await mkdir(folder);
    await writeFile(path, `#!/bin/sh\ntouch '${startedPath}'\n`);
    const pins = await readPins();
    const hasGh = async (searchPath: string): Promise<boolean> => {
      const context = await readGitHubContext({
        scope,
        env: { ...env, PATH: `${searchPath}:/usr/bin:/bin` },
        build: {},
        pins,
      });
      return context.hasGh;
    };
    expect(await hasGh(folder)).toBe(false);
    await chmod(path, 0o755);
    expect(await hasGh(folder)).toBe(true);
    expect(await hasGh(".:bin")).toBe(false);
    await expect(chmod(startedPath, 0o600)).rejects.toThrow(/ENOENT/);
  });

  it("reports no repository without Git pins", async () => {
    const { scope, env } = await createGitHarness();
    expect(
      await readGitHubContext({ scope, env, build: {}, pins: undefined }),
    ).toMatchObject({ hasRepository: false });
  });
});
