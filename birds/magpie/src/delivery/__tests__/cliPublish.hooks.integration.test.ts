import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeTrackedFixtures } from "../../guards/__tests__/cliGuardsHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { readBuildStatus } from "./cliDeliveryTestHelpers.ts";
import {
  buildProjectPath,
  buildReadyProject,
  expectNothingPublished,
  type ReadyBuild,
} from "./cliPublishTestHelpers.ts";

const _fixtures: CliFixture[] = [];
const _TIMEOUT_MS = 60_000;

/**
 * One finished build that every test publishes from the start.
 *
 * Building it takes much longer than publishing, and `reset()` puts back
 * everything that a publication changes.
 */
let _build: ReadyBuild;

beforeAll(async () => {
  _build = await buildReadyProject(_fixtures);
}, 120_000);

beforeEach(async () => {
  await _build.reset();
});

afterAll(async () => {
  await closeTrackedFixtures(_fixtures);
});

describe("hooks and signing", () => {
  it(
    "stops before the push if a hook edited a file",
    async () => {
      await _build.writeHook("pre-commit", "echo hook >> src/date.ts");
      const stderr = await _build.openAndStop();
      expect(stderr).toMatch(/not the confirmed ones.*src\/date\.ts/);
      expect(stderr).toMatch(
        /local branch magpie\/.* with commit [0-9a-f]{12}/,
      );
      expect(await _build.openAndStop()).toMatch(/src\/date\.ts/);
      await expectNothingPublished(_build);

      await _build.harness.git("restore", "--", "src/date.ts");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "stops before the push if a hook rewrote only the commit",
    async () => {
      await _build.writeHook(
        "pre-commit",
        'blob=$(echo hook | git hash-object -w --stdin)\ngit update-index --cacheinfo "100644,$blob,src/date.ts"',
      );
      expect(await _build.openAndStop()).toMatch(
        /does not hold these files as you confirmed.*src\/date\.ts/,
      );
      await _build.writeHook("pre-commit", "exit 0");
      expect(await _build.openAndStop()).toMatch(/src\/date\.ts.*--close/s);
      await expectNothingPublished(_build);
    },
    _TIMEOUT_MS,
  );

  it(
    "stops before the push if a hook took a file out of the commit",
    async () => {
      // The commit then deletes the file, so its path is still in the changes.
      const script = "git rm --quiet --cached src/date.ts";
      await _build.writeHook("pre-commit", script);
      expect(await _build.openAndStop()).toMatch(
        /does not hold these files as you confirmed.*src\/date\.ts/,
      );
      await _build.writeHook("pre-commit", "exit 0");
      expect(await _build.openAndStop()).toMatch(/src\/date\.ts.*--close/s);
      await expectNothingPublished(_build);
    },
    _TIMEOUT_MS,
  );

  it(
    "stops before the push if a hook added a file to the commit",
    async () => {
      await _build.writeHook(
        "pre-commit",
        "echo made > extra.txt\ngit add extra.txt",
      );
      expect(await _build.openAndStop()).toMatch(/also holds extra\.txt/);
      expect(await _build.openAndStop()).toMatch(/also holds extra\.txt/);
      await expectNothingPublished(_build);
    },
    _TIMEOUT_MS,
  );

  it(
    "stops before the push if a hook staged something else",
    async () => {
      // Only a hook after the commit sees the real index of `--only`.
      await _build.writeHook(
        "post-commit",
        'blob=$(echo hook | git hash-object -w --stdin)\ngit update-index --add --cacheinfo "100644,$blob,extra.txt"',
      );
      expect(await _build.openAndStop()).toMatch(
        /staged version of a file outside of this pull request changed/,
      );
      await expectNothingPublished(_build);

      await _build.harness.git("rm", "--quiet", "--cached", "extra.txt");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "goes on after a hook that rejected the commit",
    async () => {
      await _build.writeHook("pre-commit", "echo 'lint failed' >&2\nexit 1");
      const stderr = await _build.openAndStop();
      expect(stderr).toMatch(/lint failed/);
      expect(stderr).toMatch(/`git commit` failed \(exit 1\)/);
      expect(stderr).toMatch(/without a new commit, nothing was pushed/);
      expect(stderr).toContain(`--open-pr ${_build.digest}`);
      await expectNothingPublished(_build);
      const { project } = _build.harness;
      const { buildId, digest } = _build;
      expect(await readBuildStatus({ project, buildId })).toMatchObject({
        state: "ready",
        nextCommand: expect.stringContaining(`--open-pr ${digest}`),
        publication: { branch: "done", commit: { status: "started" } },
      });

      await _build.writeHook("pre-commit", "exit 0");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "goes on after signing failed",
    async () => {
      const { git } = _build.harness;
      await git("config", "commit.gpgSign", "true");
      await git("config", "gpg.program", "/usr/bin/false");
      expect(await _build.openAndStop()).toMatch(/`git commit` failed/);
      await git("config", "commit.gpgSign", "false");
      await _build.openAndFinish();
    },
    _TIMEOUT_MS,
  );

  it(
    "does not change how the patterns of a hook work",
    async () => {
      await _build.writeHook(
        "pre-commit",
        "git diff --cached --name-only -- '*.ts' > .git/seen-by-hook",
      );
      await _build.openAndFinish();
      expect(
        await readFile(
          buildProjectPath({ build: _build, path: ".git/seen-by-hook" }),
          "utf8",
        ),
      ).toBe("src/date.ts\nsrc/new.ts\n");
    },
    _TIMEOUT_MS,
  );
});
