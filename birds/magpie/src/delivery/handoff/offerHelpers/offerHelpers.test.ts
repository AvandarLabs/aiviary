import { describe, expect, it } from "vitest";
import {
  createFinding,
  createRound,
  createRows,
} from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import type { GitHubContext, HandoffFiles } from "../handoff.types.ts";
import { deriveOffer } from "./offerHelpers.ts";
import {
  createGitHubContext,
  createHandoffDraft,
  createHandoffFiles,
  createReviewedBuild,
} from "../__tests__/handoffTestHelpers.ts";

type OfferCase = {
  build?: Partial<BuildRecord>;
  git?: Partial<GitHubContext>;
  files?: Partial<HandoffFiles>;
  hasManualStep?: boolean;
};

/** Derives the offer of a build in which only the given facts are unusual. */
function _derive(options: Readonly<OfferCase>): ReturnType<typeof deriveOffer> {
  const { build, git, files, hasManualStep } = options;
  return deriveOffer({
    build: createReviewedBuild(build),
    draft: createHandoffDraft({ hasManualStep }),
    git: createGitHubContext(git),
    files: createHandoffFiles(files),
  });
}

describe("deriveOffer", () => {
  it("offers a pull request if everything is clear", () => {
    expect(_derive({})).toEqual({ kind: "ready" });
  });

  it.each<[string, OfferCase, RegExp, RegExp]>([
    [
      "a failing check",
      {
        build: {
          finalRows: createRows({ dates: 0, types: 2, lint: 0, slow: 0 }),
        },
      },
      /Check types fails \(exit 2\)\.$/,
      /--accept-changes/,
    ],
    [
      "a check that failed before the build",
      {
        build: {
          startRows: createRows({ dates: 1, types: 0, lint: 0, slow: 1 }),
          finalRows: createRows({ dates: 0, types: 0, lint: 0, slow: 1 }),
        },
      },
      /Check slow fails \(exit 1\)\. It also failed before the build\./,
      /--accept-changes/,
    ],
    [
      "a check without a result",
      {
        build: {
          finalRows: [
            ...createRows({ dates: 0, types: 0, lint: 0 }),
            { id: "slow", failureKind: "denied" },
          ],
        },
      },
      /Check slow has no result \(denied\)/,
      /--accept-changes/,
    ],
    [
      "a detached HEAD",
      { git: { branch: undefined } },
      /detached HEAD/,
      /new build/,
    ],
    ["no commit", { git: { head: undefined } }, /no commit/, /new build/],
    [
      "no GitHub remote",
      { git: { remote: undefined, repository: undefined, base: undefined } },
      /no GitHub remote/i,
      /git remote add.*--remote/,
    ],
    [
      "a remote elsewhere",
      { git: { remote: "fork", repository: undefined, base: undefined } },
      /remote fork.*GitHub/,
      /--remote/,
    ],
    [
      "an address with a password instead of a remote",
      {
        git: {
          remote: "https://me:secret@github.com/acme/demo.git",
          repository: undefined,
          base: undefined,
        },
      },
      /remote https:\/\/github\.com\/acme\/demo\.git does not exist/,
      /--remote/,
    ],
    [
      "an unknown base",
      { git: { base: undefined } },
      /base branch/,
      /--base <branch>/,
    ],
    [
      "a base that was never fetched",
      { build: { base: "develop" }, git: { base: undefined } },
      /develop/,
      /git fetch origin/,
    ],
    [
      "a remote that pushes to a fork",
      {
        git: {
          pushAddress: "git@github.com:me/demo.git",
          isPushedToFork: true,
        },
      },
      /push to the remote origin goes to another GitHub repository than acme\/demo/,
      /--unset-all remote\.origin\.pushurl.*--remote <name>/,
    ],
    ["no gh", { git: { hasGh: false } }, /`gh`/, /cli\.github\.com/],
    ["no changed files", { files: { files: [] } }, /no files/, /--close/],
  ])("offers nothing with %s", (_name, options, reason, fix) => {
    expect(_derive(options)).toEqual({
      kind: "none",
      reasons: [
        {
          reason: expect.stringMatching(reason),
          fix: expect.stringMatching(fix),
        },
      ],
    });
  });

  it("names nothing else about Git in a plain folder", () => {
    const offer = _derive({
      git: {
        hasRepository: false,
        branch: undefined,
        head: undefined,
        remote: undefined,
        repository: undefined,
        base: undefined,
        hasGh: false,
      },
      files: { files: [] },
    });
    expect(offer).toEqual({
      kind: "none",
      reasons: [
        { reason: expect.stringMatching(/not a Git/), fix: expect.any(String) },
      ],
    });
  });

  it("lists every reason that is known", () => {
    const offer = _derive({
      build: {
        finalRows: createRows({ dates: 1, types: 0, lint: 0, slow: 1 }),
      },
      git: { hasGh: false },
    });
    expect(offer).toMatchObject({ kind: "none" });
    expect("reasons" in offer ? offer.reasons : []).toHaveLength(3);
  });

  it.each<[string, OfferCase, RegExp]>([
    ["a manual step", { hasManualStep: true }, /C2/],
    [
      "an open finding",
      {
        build: {
          rounds: [
            createRound({
              status: "ended",
              endReason: "No fix was kept.",
              findings: [createFinding({ id: "R1F1", status: "open" })],
            }),
          ],
        },
      },
      /open.*R1F1/,
    ],
    [
      "an unverified finding",
      {
        build: {
          rounds: [
            createRound({
              status: "ended",
              endReason: "Nothing was reproduced.",
              findings: [createFinding({ id: "R1F1", status: "unverified" })],
            }),
          ],
        },
      },
      /could not be shown.*R1F1/,
    ],
    [
      "an incomplete review",
      { build: { rounds: [createRound({ status: "incomplete" })] } },
      /review.*incomplete/i,
    ],
    [
      "a mixed file",
      { files: { mixedPaths: ["src/date.ts"] } },
      /1 file .*before the build/,
    ],
    [
      "left-out files",
      { files: { leftOutPaths: ["a.txt", "b.txt"] } },
      /2 uncommitted files/,
    ],
  ])("offers a draft with %s", (_name, options, reason) => {
    expect(_derive(options)).toEqual({
      kind: "draft",
      reasons: [expect.stringMatching(reason)],
    });
  });

  it("offers a draft for a plan without checks", () => {
    const offer = _derive({ build: { checks: [], finalRows: [] } });
    expect(offer).toMatchObject({ kind: "draft" });
    expect(JSON.stringify(offer)).toMatch(/plan has no checks/);
  });

  it("does not repeat file names in the draft reasons", () => {
    const offer = _derive({ files: { leftOutPaths: ["secret-plan.txt"] } });
    expect(JSON.stringify(offer)).not.toContain("secret-plan");
  });
});
