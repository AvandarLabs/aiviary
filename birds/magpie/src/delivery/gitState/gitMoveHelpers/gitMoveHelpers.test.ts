import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import type { GitPins } from "../../records/delivery.types.ts";
import { findGitMove } from "./gitMoveHelpers.ts";
import { readGitPins } from "../gitStateHelpers/gitStateHelpers.ts";

const _HEAD = "a".repeat(40);
const _OTHER_HEAD = "b".repeat(40);

const _BEFORE: GitPins = {
  branch: "main",
  head: _HEAD,
  indexSha256: "a".repeat(64),
  dirtyPaths: [],
};

afterEach(cleanupCheckpointTestFixtures);

describe("findGitMove", () => {
  it("finds no Git move when only files were edited", () => {
    const after = { ..._BEFORE, dirtyPaths: ["src/date.ts"] };
    expect(findGitMove({ before: _BEFORE, after })).toBeUndefined();
  });

  it.each<[string, GitPins, GitPins | undefined, RegExp, string]>([
    [
      "another branch",
      _BEFORE,
      { ..._BEFORE, branch: "other" },
      /branch changed from main to other/,
      "`git switch main`",
    ],
    [
      "a branch that a shell would split",
      { ..._BEFORE, branch: "it's;here" },
      _BEFORE,
      /branch changed/,
      "`git switch 'it'\\''s;here'`",
    ],
    [
      "a branch instead of a detached HEAD",
      { ..._BEFORE, branch: undefined },
      _BEFORE,
      /from a detached HEAD to main/,
      `\`git switch --detach ${_HEAD}\``,
    ],
    [
      "another commit",
      _BEFORE,
      { ..._BEFORE, head: _OTHER_HEAD },
      /HEAD moved from a{12} to b{12}/,
      `\`git reset --soft ${_HEAD}\``,
    ],
    [
      "a first commit",
      { ..._BEFORE, head: undefined },
      _BEFORE,
      /HEAD moved from no commit to a{12}/,
      "`git update-ref -d HEAD`",
    ],
    [
      "a commit of files that were staged for it",
      _BEFORE,
      { ..._BEFORE, head: _OTHER_HEAD, indexSha256: "b".repeat(64) },
      /HEAD moved/,
      "`git reset -- <file>`",
    ],
    [
      "staged files",
      _BEFORE,
      { ..._BEFORE, indexSha256: "b".repeat(64) },
      /staged files changed/i,
      "`git reset -- <file>`",
    ],
    [
      "a folder that lost its repository",
      _BEFORE,
      undefined,
      /no longer a Git repository/,
      ".git",
    ],
  ])(
    "names %s and how to put it back",
    (_name, before, after, problem, fix) => {
      const move = findGitMove({ before, after });
      expect(move?.problem).toMatch(problem);
      expect(move?.fix).toContain(fix);
    },
  );

  it("gives a command that undoes a commit made by hand", async () => {
    const { cwd, scope } = await createPlanHarness({ git: true });
    const readPins = async (): Promise<GitPins> => {
      const pins = await readGitPins({ scope });
      if (pins === undefined) {
        throw new Error("Expected a Git repository.");
      }
      return pins;
    };
    const git = (...args: string[]): Promise<string> => {
      return runCheckpointGit({ repositoryDirectory: cwd, args });
    };
    const before = await readPins();
    await git("commit", "--allow-empty", "-m", "by hand");
    const { fix = "" } = findGitMove({ before, after: await readPins() }) ?? {};
    const command = /`git ([^`]+)`/.exec(fix)?.[1] ?? "";
    await git(...command.split(" "));

    expect(findGitMove({ before, after: await readPins() })).toBeUndefined();
  });
});
