import { readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import type { GitPins } from "../../records/delivery.types.ts";
import { findGitDrift, readGitPins } from "../gitStateHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type DriftFixture = {
  cwd: string;
  git: (...args: string[]) => Promise<string>;
  findDrift: () => Promise<ReturnType<typeof findGitDrift>>;
};

/** Pins a clean repository and compares later states with those pins. */
async function _createDriftFixture(): Promise<DriftFixture> {
  const { cwd, scope } = await createPlanHarness({ git: true });
  const readPins = async (): Promise<GitPins> => {
    const pins = await readGitPins({ scope });
    if (pins === undefined) {
      throw new Error("Expected a Git repository.");
    }
    return pins;
  };
  const before = await readPins();
  return {
    cwd,
    git: (...args) => {
      return runCheckpointGit({ repositoryDirectory: cwd, args });
    },
    findDrift: async () => {
      return findGitDrift({ before, after: await readPins() });
    },
  };
}

describe("findGitDrift", () => {
  it("ignores a `git status` that rewrites the index file", async () => {
    const { cwd, git, findDrift } = await _createDriftFixture();
    const indexPath = join(cwd, ".git", "index");
    const indexBefore = await readFile(indexPath);
    const oldTime = new Date("2020-01-01T00:00:00.000Z");
    await utimes(join(cwd, "src", "date.ts"), oldTime, oldTime);

    await git("status");

    expect(await readFile(indexPath)).not.toEqual(indexBefore);
    expect(await findDrift()).toBeUndefined();
  });

  it("ignores edited, new and later restored files", async () => {
    const { cwd, git, findDrift } = await _createDriftFixture();
    await writeFile(join(cwd, "src", "date.ts"), "return 0\n");
    await writeFile(join(cwd, "new.ts"), "");
    expect(await findDrift()).toBeUndefined();

    await git("add", "new.ts");
    expect(await findDrift()).toBe("index");
    await git("rm", "--cached", "new.ts");
    expect(await findDrift()).toBeUndefined();
  });

  it("ignores a moved remote-tracking ref", async () => {
    const { git, findDrift } = await _createDriftFixture();
    const head = await git("rev-parse", "HEAD");
    const parent = await git("rev-parse", "HEAD^");
    await git("update-ref", "refs/remotes/origin/main", parent);
    expect(await findDrift()).toBeUndefined();
    await git("update-ref", "refs/remotes/origin/main", head);
    expect(await findDrift()).toBeUndefined();
  });

  it("ignores a new tag with the name of the branch", async () => {
    const { git, findDrift } = await _createDriftFixture();
    await git("tag", await git("symbolic-ref", "--short", "HEAD"));
    expect(await findDrift()).toBeUndefined();
  });

  it("ignores a file that Git is now told to hide", async () => {
    const { git, findDrift } = await _createDriftFixture();
    await git("update-index", "--assume-unchanged", "src/date.ts");
    await git("update-index", "--skip-worktree", "src/date.ts");
    expect(await findDrift()).toBeUndefined();
  });

  it("finds a staged edit", async () => {
    const { cwd, git, findDrift } = await _createDriftFixture();
    await writeFile(join(cwd, "src", "date.ts"), "return 0\n");
    await git("add", "src/date.ts");
    expect(await findDrift()).toBe("index");
  });

  it("finds a staged file mode", async () => {
    const { git, findDrift } = await _createDriftFixture();
    await git("update-index", "--chmod=+x", "src/date.ts");
    expect(await findDrift()).toBe("index");
  });

  it("finds a commit that leaves the index as it was", async () => {
    const { git, findDrift } = await _createDriftFixture();
    await git("commit", "--allow-empty", "-m", "empty");
    expect(await findDrift()).toBe("HEAD");
  });

  it("finds another branch at the same commit", async () => {
    const { git, findDrift } = await _createDriftFixture();
    const branch = await git("symbolic-ref", "--short", "HEAD");
    await git("checkout", "-b", "other");
    expect(await findDrift()).toBe("branch");
    await git("checkout", "--detach");
    expect(await findDrift()).toBe("branch");
    await git("checkout", branch);
    expect(await findDrift()).toBeUndefined();
  });

  it("names the widest change first", () => {
    const before: GitPins = {
      branch: "main",
      head: "a".repeat(40),
      indexSha256: "a".repeat(64),
      dirtyPaths: [],
    };
    const otherIndex = { ...before, indexSha256: "b".repeat(64) };
    const otherHead = { ...otherIndex, head: "b".repeat(40) };
    const otherBranch = { ...otherHead, branch: "other" };

    expect(findGitDrift({ before, after: otherIndex })).toBe("index");
    expect(findGitDrift({ before, after: otherHead })).toBe("HEAD");
    expect(findGitDrift({ before, after: otherBranch })).toBe("branch");
    expect(
      findGitDrift({ before, after: { ...before, dirtyPaths: ["a.ts"] } }),
    ).toBeUndefined();
  });
});
