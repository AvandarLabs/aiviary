import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnNativeProcess } from "../../inner/smevalsCli/nativeProcessRunnerHelpers.ts";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import { snapshotFixture } from "../innerGrade.ts";
import {
  CHECKER_PATH,
  createDirSnapshotDriver,
  REPO_ROOT,
  stageMutableTree,
} from "./testHelpers.ts";

/** Returns true iff `pid` still exists according to POSIX signal 0. */
function _isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return getErrorCode(error) !== "ESRCH";
  }
}

describe("innerGrade outer SIGKILL staging directory cleanup", () => {
  it("removes and verifies host grading staging directory after outer SIGKILL past TERM grace (N1)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-n1-staging-")),
    );
    const fakeBinDir = join(tempRoot, "bin");
    const dockerStateDir = join(tempRoot, "docker-state");
    const fakeDockerPath = join(fakeBinDir, "docker");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await mkdir(dockerStateDir, { mode: 0o700 });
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
        "  const marker = join(stateDir, `${name}.running`);",
        "  writeFileSync(marker, JSON.stringify({ pid: process.pid, name }));",
        '  writeFileSync(join(stateDir, "last-run.json"), JSON.stringify({ pid: process.pid, name, workDirHost }));',
        '  process.stderr.write("__MAGPIE_GRADER_READY__\\n");',
        "  setInterval(() => {",
        "    if (!existsSync(marker)) { process.exit(137); }",
        "  }, 20);",
        '} else if (args[0] === "rm") {',
        "  const name = args[args.length - 1];",
        "  const delayMs = Number(process.env.FAKE_DOCKER_RM_DELAY_MS || 0);",
        "  setTimeout(() => {",
        "    const marker = join(stateDir, `${name}.running`);",
        "    if (existsSync(marker)) { unlinkSync(marker); }",
        "    process.exit(0);",
        "  }, delayMs);",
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
    await snapshotFixture({
      id,
      containerId: "ctr",
      runDir,
      driver: createDirSnapshotDriver(new Map([["ctr", containerDir]])),
      repoRoot: REPO_ROOT,
    });
    const fakeImage = `node@sha256:${"b".repeat(64)}`;
    const containersFile = join(tempRoot, "grader-containers.txt");
    const stagingDirsFile = join(tempRoot, "grader-staging-dirs.txt");
    let observedStageRoot: string | undefined;
    try {
      const abortController = new AbortController();
      const checkerPromise = spawnNativeProcess({
        command: process.execPath,
        argv: [CHECKER_PATH],
        cwd: tempRoot,
        env: {
          PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
          FAKE_DOCKER_RM_DELAY_MS: "2600",
          SMEVALS_RUN_DIR: runDir,
          SMEVALS_TASK: id,
          SMEVALS_TASK_FIXTURE: id,
          MAGPIE_INNER_GRADER_IMAGE: fakeImage,
          MAGPIE_INNER_GRADER_CONTAINERS_FILE: containersFile,
          MAGPIE_INNER_GRADER_STAGING_DIRS_FILE: stagingDirsFile,
        },
        signal: abortController.signal,
      });
      let runInfo:
        | { pid: number; name: string; workDirHost: string }
        | undefined;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        try {
          runInfo = JSON.parse(
            await readFile(join(dockerStateDir, "last-run.json"), "utf8"),
          ) as { pid: number; name: string; workDirHost: string };
          break;
        } catch {
          await new Promise((resolveWait) => {
            setTimeout(resolveWait, 25);
          });
        }
      }
      expect(runInfo).toBeDefined();
      observedStageRoot = dirname(runInfo!.workDirHost);
      // Confirm host staging directory and hidden test exist before outer
      // abort.
      expect(
        (
          await lstat(join(runInfo!.workDirHost, "test", "hidden.test.mjs"))
        ).isFile(),
      ).toBe(true);

      // Abort triggers TERM, fake docker rm takes 2.6s (> 2s grace) -> KILL
      // skips checker finally.
      abortController.abort();
      await checkerPromise;

      expect(_isPidAlive(runInfo!.pid)).toBe(false);
      await expect(
        lstat(join(dockerStateDir, `${runInfo!.name}.running`)),
      ).rejects.toThrow();
      await expect(
        lstat(join(runInfo!.workDirHost, "test", "hidden.test.mjs")),
      ).rejects.toThrow();
      await expect(lstat(observedStageRoot)).rejects.toThrow();

      // Reject when a recorded staging directory cannot be verified/removed.
      const invalidStagingFile = join(tempRoot, "bad-staging-dirs.txt");
      const externalDir = join(tempRoot, "not-a-grader-stage");
      await mkdir(externalDir, { mode: 0o700 });
      await writeFile(invalidStagingFile, `${externalDir}\n`, { mode: 0o600 });
      await expect(
        spawnNativeProcess({
          command: process.execPath,
          argv: ["-e", "process.exit(0);"],
          cwd: tempRoot,
          env: {
            PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
            MAGPIE_INNER_GRADER_STAGING_DIRS_FILE: invalidStagingFile,
          },
        }),
      ).rejects.toThrow(/staging directory/i);
    } finally {
      if (observedStageRoot !== undefined) {
        await rm(observedStageRoot, { recursive: true, force: true });
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 25_000);
});
