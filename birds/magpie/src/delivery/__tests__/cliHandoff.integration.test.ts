import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import { assertCleanPtyTelemetry } from "../../planning/__tests__/cliPlanningPtyFixtureHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import type { DeliveryResult } from "../report/report.types.ts";
import {
  EMPTY_REVIEW,
  createWriteTurns,
  readBuildStatus,
  readDeliveryFailure,
  readDeliveryResult,
} from "./cliDeliveryTestHelpers.ts";
import {
  createHandoffProject,
  type HandoffProject,
} from "./cliHandoffTestHelpers.ts";

const _fixtures: CliFixture[] = [];
const _QUESTION = "What should happen with this build?";

afterEach(async () => {
  await closeTrackedFixtures(_fixtures);
});

/** Returns the digest that a result tells the person to confirm. */
function _getDigest(result: Readonly<DeliveryResult>): string {
  const digest = /--open-pr ([0-9a-f]{64})$/.exec(
    result.nextCommand ?? "",
  )?.[1];
  if (digest === undefined) {
    throw new Error(`No digest in: ${result.nextCommand}`);
  }
  return digest;
}

/** Runs `--open-pr`, requires a refusal, and returns what it said. */
async function _refuseToOpen(
  options: Readonly<{
    harness: HandoffProject;
    buildId: string;
    digest: string;
  }>,
): Promise<string> {
  const { harness, buildId, digest } = options;
  const run = await harness.run({
    args: ["--resume", buildId, "--open-pr", digest],
    ollamaUnavailable: true,
  });
  expect(run.requests).toEqual([]);
  return readDeliveryFailure(run);
}

describe("the hand-off of a finished build", () => {
  it("saves an exact pull request and changes nothing in Git", async () => {
    const harness = await createHandoffProject({ tracked: _fixtures });
    const { fixture } = harness.project;
    const before = await harness.readGitState();
    const run = await harness.build();
    const result = readDeliveryResult(run);
    const { buildId } = result;

    expect(result).toMatchObject({
      state: "ready",
      offer: { kind: "ready" },
      handoff: {
        repository: "acme/demo",
        remote: "origin",
        base: "main",
        startBranch: "main",
        isDraft: false,
        aheadSubjects: [],
        files: [{ path: "src/date.ts", change: "changed" }],
        leftOutPaths: [],
        mixedPaths: [],
      },
    });
    const digest = _getDigest(result);
    const bytes = await readFile(
      join(fixture.birdHome, "builds", buildId, "handoff.json"),
    );
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest);
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(result.handoff);
    [
      result.handoff?.title,
      result.handoff?.branch,
      "changed src/date.ts",
      digest,
    ].forEach((shown) => {
      expect(run.stderr).toContain(shown);
    });
    expect(result.handoff?.body).not.toContain(fixture.project);
    expect(
      await readBuildStatus({ project: harness.project, buildId }),
    ).toEqual(result);

    expect(await harness.readGitState()).toBe(before);
    expect(await harness.sandbox.readGitCommands()).toEqual([]);
    expect(await harness.sandbox.readGhLog()).toEqual([]);
  }, 120_000);

  it("refuses a wrong digest, drifted files, index, branch, or remote, and an edited hand-off", async () => {
    const harness = await createHandoffProject({ tracked: _fixtures });
    const { project: folder } = harness.project.fixture;
    const sourcePath = join(folder, "src/date.ts");
    const { buildId, ...result } = readDeliveryResult(await harness.build());
    const digest = _getDigest({ buildId, ...result });
    const refuse = (): Promise<string> => {
      return _refuseToOpen({ harness, buildId, digest });
    };

    const wrongDigest = "a".repeat(64);
    expect(
      await _refuseToOpen({ harness, buildId, digest: wrongDigest }),
    ).toMatch(/does not match/);

    await writeFile(sourcePath, "fixed by hand\n");
    expect(await refuse()).toMatch(/files changed.*src\/date\.ts/);
    await writeFile(sourcePath, "fixed\n");

    await harness.git("add", "src/date.ts");
    expect(await refuse()).toMatch(/staged files changed/);
    await harness.git("reset", "--quiet", "--", "src/date.ts");

    await harness.git("switch", "--quiet", "-c", "other");
    expect(await refuse()).toMatch(/branch changed from main to other/);
    await harness.git("switch", "--quiet", "main");

    const address = "https://github.com/acme/other.git";
    await harness.git("remote", "set-url", "origin", address);
    expect(await refuse()).toMatch(/Changed:.*GitHub repository/);
    await harness.git("remote", "set-url", "--push", "origin", "/elsewhere");
    await harness.git(
      "remote",
      "set-url",
      "origin",
      "https://github.com/acme/demo.git",
    );
    expect(await refuse()).toMatch(/Changed:.*push address/);
    await harness.git("config", "--unset", "remote.origin.pushurl");
    await writeFile(sourcePath, "fixed by hand\n");
    const accepted = await harness.run({
      args: ["--resume", buildId, "--accept-changes", "--non-interactive"],
      ollamaUnavailable: false,
    });
    const newDigest = _getDigest(readDeliveryResult(accepted));
    expect(newDigest).not.toBe(digest);
    expect(await refuse()).toMatch(/does not match/);

    const { birdHome } = harness.project.fixture;
    const handoffPath = join(birdHome, "builds", buildId, "handoff.json");
    const text = await readFile(handoffPath, "utf8");
    await writeFile(handoffPath, text.replace("acme/demo", "evil/demo"));
    expect(
      await _refuseToOpen({ harness, buildId, digest: newDigest }),
    ).toMatch(/saved pull request.*was changed/);
    const status = await harness.run({
      args: ["--resume", buildId, "--status"],
      ollamaUnavailable: true,
    });
    expect(status.stderr).toMatch(/missing or was changed/);
    const { handoff, nextCommand } = readDeliveryResult(status);
    expect(handoff).toBeUndefined();
    expect(nextCommand).not.toContain("--open-pr");
    expect(await harness.sandbox.readGhLog()).toEqual([]);
  }, 180_000);

  it("offers a draft that names mixed and left-out files", async () => {
    const harness = await createHandoffProject({
      tracked: _fixtures,
      uncommittedFiles: {
        "src/date.ts": "return undefined\n",
        "notes.txt": "mine\n",
        "debug.log": "noise\n",
      },
    });
    // The person's own Git ignores logs, but no file of the project says so.
    const gitFolder = join(harness.project.fixture.home, ".config", "git");
    await mkdir(gitFolder, { recursive: true });
    await writeFile(join(gitFolder, "ignore"), "*.log\n");
    const run = await harness.build();
    const result = readDeliveryResult(run);

    expect(result).toMatchObject({
      offer: { kind: "draft" },
      handoff: {
        isDraft: true,
        mixedPaths: ["src/date.ts"],
        leftOutPaths: ["notes.txt"],
      },
    });
    expect(result.handoff?.draftReasons).toHaveLength(2);
    expect(result.handoff?.body).not.toContain("notes.txt");
    expect(run.stderr).toContain("notes.txt");
    expect(run.stderr).not.toContain("debug.log");
  }, 120_000);

  it("keeps a private file out that the build stops ignoring", async () => {
    const harness = await createHandoffProject({
      tracked: _fixtures,
      uncommittedFiles: {
        ".gitignore": "local.json\n",
        "local.json": "password\n",
      },
    });
    const run = await harness.run({
      args: [harness.project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...createWriteTurns({ path: ".gitignore", content: "#\n" }).slice(0, 1),
        ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
        ...EMPTY_REVIEW,
      ],
    });
    expect(readDeliveryResult(run)).toMatchObject({
      offer: { kind: "draft" },
      handoff: {
        files: [{ path: ".gitignore" }, { path: "src/date.ts" }],
        leftOutPaths: ["local.json"],
        mixedPaths: [".gitignore"],
      },
    });
  }, 120_000);

  it("offers a draft if the build ignores a person's file", async () => {
    const harness = await createHandoffProject({
      tracked: _fixtures,
      uncommittedFiles: { "data/cases.json": "mine\n" },
    });
    const run = await harness.run({
      args: [harness.project.plan.runId, "--non-interactive"],
      chatSteps: [
        ...createWriteTurns({
          path: ".gitignore",
          content: "data/\n",
        }).slice(0, 1),
        ...createWriteTurns({ path: "src/date.ts", content: "fixed\n" }),
        ...EMPTY_REVIEW,
      ],
    });
    expect(readDeliveryResult(run)).toMatchObject({
      offer: { kind: "draft" },
      handoff: {
        isDraft: true,
        files: [{ path: ".gitignore" }, { path: "src/date.ts" }],
        leftOutPaths: ["data/cases.json"],
      },
    });
  }, 120_000);

  it("explains why it offers nothing, and offers once that is repaired", async () => {
    const harness = await createHandoffProject({
      tracked: _fixtures,
      hasRemote: false,
    });
    const run = await harness.build();
    const result = readDeliveryResult(run);
    const { buildId } = result;
    expect(result).toMatchObject({
      state: "ready",
      offer: {
        kind: "none",
        reasons: [{ reason: expect.stringMatching(/no GitHub remote/) }],
      },
      nextCommand: `magpie --magpie-build --resume ${buildId}`,
    });
    expect(result.handoff).toBeUndefined();
    expect(run.stderr).toMatch(/No pull request can be offered/);

    await harness.git("remote", "add", "fork", "git@github.com:acme/demo.git");
    await harness.git("update-ref", "refs/remotes/fork/develop", "HEAD");
    const resumed = await harness.run({
      args: [
        "--resume",
        buildId,
        "--base",
        "develop",
        "--remote",
        "fork",
        "--non-interactive",
      ],
      ollamaUnavailable: true,
    });
    expect(resumed.requests).toEqual([]);
    expect(readDeliveryResult(resumed)).toMatchObject({
      offer: { kind: "ready" },
      handoff: { base: "develop", remote: "fork" },
    });
  }, 120_000);

  it("offers nothing in a plain folder", async () => {
    const harness = await createHandoffProject({
      tracked: _fixtures,
      isGitRepo: false,
    });
    expect(readDeliveryResult(await harness.build())).toMatchObject({
      state: "ready",
      offer: {
        kind: "none",
        reasons: [{ reason: expect.stringMatching(/not a Git repository/) }],
      },
    });
  }, 90_000);
});

describe("the question on a terminal", () => {
  it("leaves the build, or closes it, but opens nothing by itself", async () => {
    const harness = await createHandoffProject({ tracked: _fixtures });
    const before = await harness.readGitState();
    const { buildId } = readDeliveryResult(await harness.build());
    const answer = (send: readonly string[]) => {
      return harness.run({
        args: ["--resume", buildId],
        ollamaUnavailable: true,
        pty: {
          steps: send.map((keys, index) => {
            return index === 0
              ? { waitFor: _QUESTION, delayMs: 200, send: keys }
              : { delayMs: 200, waitFor: "❯ Close", send: keys };
          }),
        },
      });
    };

    for (const keys of ["\r", "\u001b", "\u0003"]) {
      const left = await answer([keys]);
      assertCleanPtyTelemetry(left);
      expect(left.requests).toEqual([]);
      expect(readDeliveryResult(left)).toMatchObject({
        state: "ready",
        nextCommand: expect.stringMatching(/--open-pr [0-9a-f]{64}$/),
      });
    }
    const closed = await answer(["\u001b[B\u001b[B", "\r"]);
    assertCleanPtyTelemetry(closed);
    expect(readDeliveryResult(closed).state).toBe("closed");
    expect(await harness.readGitState()).toBe(before);
    expect(await harness.sandbox.readGhLog()).toEqual([]);
  }, 180_000);

  it("runs the same checks as the flag before it opens anything", async () => {
    const harness = await createHandoffProject({ tracked: _fixtures });
    const { buildId } = readDeliveryResult(await harness.build());
    const before = await harness.readGitState();
    const path = join(harness.project.fixture.project, "src/date.ts");
    const run = await harness.run({
      args: ["--resume", buildId],
      ollamaUnavailable: true,
      pty: {
        steps: [
          {
            waitFor: _QUESTION,
            delayMs: 200,
            writeFile: { path, content: "fixed, then edited\n" },
            send: "\u001b[B",
          },
          { waitFor: "❯ Open pull request", send: "\r" },
        ],
      },
    });
    assertCleanPtyTelemetry(run);
    expect(readDeliveryFailure(run)).toMatch(/files changed.*src\/date\.ts/);
    expect(await harness.readGitState()).toBe(before);
    expect(await harness.sandbox.readGhLog()).toEqual([]);
  }, 120_000);
});
