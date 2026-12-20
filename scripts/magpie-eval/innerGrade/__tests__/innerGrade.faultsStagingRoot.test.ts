import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli/nativeProcessRunnerHelpers.ts";
import { buildSmevalsToolEnv } from "../../inner/smevalsCli/smevalsCli.ts";
import { ensureRecordedGradingStagingDirsRemoved } from "../dockerGrader/gradingResourceTrackingHelpers.ts";
import { snapshotFixture } from "../innerGrade.ts";
import {
  CHECKER_PATH,
  createDirSnapshotDriver,
  REPO_ROOT,
  stageMutableTree,
} from "./testHelpers.ts";

describe("innerGrade canonical staging mount roots and platform permissions", () => {
  it("shares one canonical staging mount root across parent and sterile checker on Linux TMPDIR override (F4)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-f4-linux-root-")),
    );
    const parentTmpDir = join(tempRoot, "private-parent-tmp");
    const emptyHome = join(tempRoot, "empty-home");
    const uvCacheDir = join(tempRoot, "uv-cache");
    const fakeBinDir = join(tempRoot, "bin");
    const dockerStateDir = join(tempRoot, "docker-state");
    const fakeDockerPath = join(fakeBinDir, "docker");
    await Promise.all([
      mkdir(parentTmpDir, { mode: 0o700 }),
      mkdir(emptyHome, { mode: 0o700 }),
      mkdir(uvCacheDir, { mode: 0o700 }),
      mkdir(fakeBinDir, { mode: 0o700 }),
      mkdir(dockerStateDir, { mode: 0o700 }),
    ]);
    await writeFile(
      fakeDockerPath,
      [
        `#!${process.execPath}`,
        'const { existsSync, mkdirSync, unlinkSync, writeFileSync } = require("node:fs");',
        'const { join } = require("node:path");',
        `const stateDir = ${JSON.stringify(dockerStateDir)};`,
        "mkdirSync(stateDir, { recursive: true });",
        "const args = process.argv.slice(2);",
        'if (args[0] === "run") {',
        '  const nameIdx = args.indexOf("--name");',
        '  const name = nameIdx >= 0 ? args[nameIdx + 1] : "unnamed";',
        '  const workMount = args.find((arg) => arg.endsWith(":/work:ro")) || "";',
        '  const workDirHost = workMount.slice(0, -":/work:ro".length);',
        '  writeFileSync(join(stateDir, "last-run.json"), JSON.stringify({ name, workDirHost }));',
        '  process.stderr.write("__MAGPIE_GRADER_READY__\\n");',
        '  if (process.env.FAKE_DOCKER_HOLD === "1") {',
        "    const marker = join(stateDir, `${name}.running`);",
        '    writeFileSync(marker, "running");',
        "    setInterval(() => {",
        "      if (!existsSync(marker)) { process.exit(137); }",
        "    }, 20);",
        "  } else {",
        '    process.stdout.write("TAP version 13\\n# tests 6\\n# suites 2\\n# pass 6\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n");',
        "    process.exit(0);",
        "  }",
        '} else if (args[0] === "rm") {',
        "  const name = args[args.length - 1];",
        "  const marker = join(stateDir, `${name}.running`);",
        "  if (existsSync(marker)) { unlinkSync(marker); }",
        "  process.exit(0);",
        '} else if (args[0] === "inspect") {',
        "  const name = args[args.length - 1];",
        "  const marker = join(stateDir, `${name}.running`);",
        "  if (existsSync(marker)) {",
        '    process.stdout.write("true\\n");',
        "    process.exit(0);",
        "  }",
        "  process.stderr.write(`Error: No such object: ${name}\\n`);",
        "  process.exit(1);",
        "} else {",
        "  process.exit(1);",
        "}",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeDockerPath, 0o755);

    const id = "csv-quoted-fields" as const;
    const runDir = join(tempRoot, "run");
    const containerDir = join(tempRoot, "ctr");
    await mkdir(runDir, { mode: 0o700 });
    await stageMutableTree(id, containerDir);
    const fixture = await loadFixture(id, REPO_ROOT);
    await writeFile(
      join(containerDir, ...fixture.allowedPath.split("/")),
      await readFile(fixture.referencePath),
      { mode: 0o644 },
    );
    await chmod(join(containerDir, ...fixture.allowedPath.split("/")), 0o644);
    await snapshotFixture({
      id,
      containerId: "ctr",
      runDir,
      driver: createDirSnapshotDriver(new Map([["ctr", containerDir]])),
      repoRoot: REPO_ROOT,
    });

    const prevTmpDir = process.env.TMPDIR;
    const prevPlatformDescriptor = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    );
    const fakeImage = `node@sha256:${"c".repeat(64)}`;
    const containersFile = join(emptyHome, "grader-containers.txt");
    const stagingDirsFile = join(emptyHome, "grader-staging-dirs.txt");
    try {
      // Simulate Linux parent with private TMPDIR override and sterile child
      // env.
      process.env.TMPDIR = parentTmpDir;
      Object.defineProperty(process, "platform", {
        value: "linux",
        configurable: true,
      });
      const sterileEnv = buildSmevalsToolEnv({
        emptyHome,
        uvCacheDir,
        path: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        graderImageDigest: fakeImage,
        graderContainersFile: containersFile,
        graderStagingDirsFile: stagingDirsFile,
      });
      expect(sterileEnv.TMPDIR).toBeUndefined();

      // 1. Successful grading confirms staging cleanup under the shared root.
      const completed = await spawnNativeProcess({
        command: process.execPath,
        argv: [CHECKER_PATH],
        cwd: tempRoot,
        env: {
          ...sterileEnv,
          SMEVALS_RUN_DIR: runDir,
          SMEVALS_TASK: id,
          SMEVALS_TASK_FIXTURE: id,
        },
      });
      expect(completed.exitCode).toBe(0);
      const runInfo = JSON.parse(
        await readFile(join(dockerStateDir, "last-run.json"), "utf8"),
      ) as { name: string; workDirHost: string };
      const stageRoot = dirname(runInfo.workDirHost);
      expect(dirname(stageRoot)).toBe(parentTmpDir);
      await expect(lstat(stageRoot)).rejects.toThrow();

      // 2. Direct-child containment still rejects paths outside the shared
      // root.
      const outsideStagingFile = join(emptyHome, "outside-staging.txt");
      const escapedDir = join(tempRoot, `magpie-grade-${id}-outside01`);
      await mkdir(escapedDir, { mode: 0o700 });
      await writeFile(outsideStagingFile, `${escapedDir}\n`, { mode: 0o600 });
      expect(
        await ensureRecordedGradingStagingDirsRemoved({
          stagingDirsFile: outsideStagingFile,
        }),
      ).toBe(false);
      expect((await lstat(escapedDir)).isDirectory()).toBe(true);

      // 3. Symlinked staging root override is rejected fail-closed.
      const linkedRoot = join(tempRoot, "linked-root");
      await symlink(parentTmpDir, linkedRoot);
      const linkedStagingFile = join(emptyHome, "linked-staging.txt");
      const validLeafUnderLinked = join(
        linkedRoot,
        `magpie-grade-${id}-linked01`,
      );
      await writeFile(linkedStagingFile, `${validLeafUnderLinked}\n`, {
        mode: 0o600,
      });
      await expect(
        spawnNativeProcess({
          command: process.execPath,
          argv: ["-e", "process.exit(0);"],
          cwd: tempRoot,
          env: {
            ...sterileEnv,
            MAGPIE_INNER_GRADER_STAGING_DIRS_FILE: linkedStagingFile,
            MAGPIE_INNER_GRADER_STAGING_ROOT: linkedRoot,
          },
        }),
      ).rejects.toThrow(/staging directory/i);

      // 4. Symlinked parent TMPDIR resolves to one canonical root and cleans
      // leftovers.
      process.env.TMPDIR = linkedRoot;
      const canonicalFromLinkedEnv = buildSmevalsToolEnv({
        emptyHome,
        uvCacheDir,
        path: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        graderStagingDirsFile: stagingDirsFile,
      });
      expect(canonicalFromLinkedEnv.MAGPIE_INNER_GRADER_STAGING_ROOT).toBe(
        parentTmpDir,
      );
      const leftoverDir = join(parentTmpDir, `magpie-grade-${id}-leftover01`);
      const leftoverFile = join(emptyHome, "leftover-staging.txt");
      await mkdir(leftoverDir, { mode: 0o700 });
      await writeFile(leftoverFile, `${leftoverDir}\n`, { mode: 0o600 });
      expect(
        await ensureRecordedGradingStagingDirsRemoved({
          stagingDirsFile: leftoverFile,
          stagingMountRoot:
            canonicalFromLinkedEnv.MAGPIE_INNER_GRADER_STAGING_ROOT,
        }),
      ).toBe(true);
      await expect(lstat(leftoverDir)).rejects.toThrow();
    } finally {
      if (prevPlatformDescriptor !== undefined) {
        Object.defineProperty(process, "platform", prevPlatformDescriptor);
      }
      if (prevTmpDir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpDir;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
