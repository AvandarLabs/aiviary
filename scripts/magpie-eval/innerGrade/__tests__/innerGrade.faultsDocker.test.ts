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
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { spawnNativeProcess } from "../../inner/smevalsCli/nativeProcessRunnerHelpers.ts";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import { runInOfflineDockerGrader } from "../dockerGrader/dockerGrader.ts";
import { gradeFixture, snapshotFixture } from "../innerGrade.ts";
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

describe("innerGrade Docker timeout, abort, and SIGKILL staging cleanup", () => {
  it("keeps Docker grading client in outer group and awaits confirmed container removal on timeout and abort (I5, I7)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-docker-cancel-")),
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
        "  const marker = join(stateDir, `${name}.running`);",
        "  writeFileSync(marker, JSON.stringify({ pid: process.pid, name }));",
        '  writeFileSync(join(stateDir, "last-run.json"), JSON.stringify({ pid: process.pid, name }));',
        '  process.stderr.write("__MAGPIE_GRADER_READY__\\n");',
        "  setTimeout(() => { process.exit(124); }, 15000);",
        "  setInterval(() => {",
        "    if (!existsSync(marker)) { process.exit(137); }",
        "  }, 20);",
        '} else if (args[0] === "rm") {',
        "  const name = args[args.length - 1];",
        '  if (process.env.FAKE_DOCKER_FAIL_RM === "1") {',
        '    process.stderr.write("Error response from daemon: busy\\n");',
        "    process.exit(1);",
        "  }",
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
    const fixture = await loadFixture(id, REPO_ROOT);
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
    const fakeImage = `node@sha256:${"a".repeat(64)}`;
    const prevPath = process.env.PATH;
    const prevRmDelay = process.env.FAKE_DOCKER_RM_DELAY_MS;
    const prevFailRm = process.env.FAKE_DOCKER_FAIL_RM;
    try {
      // 1. Checker's own timeout must await docker rm -f + inspect
      // confirmation.
      process.env.PATH = `${fakeBinDir}:${prevPath ?? ""}`;
      process.env.FAKE_DOCKER_RM_DELAY_MS = "120";
      delete process.env.FAKE_DOCKER_FAIL_RM;
      const timedOutResult = await runInOfflineDockerGrader({
        fixture,
        runDir,
        submissionBytes: Buffer.from("export function parseRecord() {}\n"),
        submissionMode: 0o644,
        timeoutMs: 1_000,
        imageDigest: fakeImage,
        nodePathInContainer: process.execPath,
      });
      const lastRun1 = JSON.parse(
        await readFile(join(dockerStateDir, "last-run.json"), "utf8"),
      ) as { pid: number; name: string };
      expect(timedOutResult.launcherStarted).toBe(true);
      expect(timedOutResult.timedOut).toBe(true);
      expect(timedOutResult.cleanupFailed).not.toBe(true);
      // Container marker MUST already be removed before
      // runInOfflineDockerGrader returned!
      await expect(
        lstat(join(dockerStateDir, `${lastRun1.name}.running`)),
      ).rejects.toThrow();

      // 2. If container removal fails on timeout, cleanupFailed MUST be
      // true -> incomplete grade.
      process.env.FAKE_DOCKER_FAIL_RM = "1";
      process.env.FAKE_DOCKER_RM_DELAY_MS = "0";
      const failedRemovalGrade = await gradeFixture({
        id,
        runDir,
        timeoutMs: 1_000,
        imageDigest: fakeImage,
        nodePathInContainer: process.execPath,
        repoRoot: REPO_ROOT,
      });
      expect(failedRemovalGrade.complete).toBe(false);
      expect(failedRemovalGrade.outcome).toBe("incomplete");
      expect(failedRemovalGrade.reasonCodes).toContain("grader_failed");
      const lastRun2 = JSON.parse(
        await readFile(join(dockerStateDir, "last-run.json"), "utf8"),
      ) as { pid: number; name: string };
      await rm(join(dockerStateDir, `${lastRun2.name}.running`), {
        force: true,
      });

      // 3. Outer abort via spawnNativeProcess kills non-detached docker client
      // AND removes container.
      delete process.env.FAKE_DOCKER_FAIL_RM;
      const containersFile = join(tempRoot, "grader-containers.txt");
      const abortController = new AbortController();
      await rm(join(dockerStateDir, "last-run.json"), { force: true });
      const checkerPromise = spawnNativeProcess({
        command: process.execPath,
        argv: [CHECKER_PATH],
        cwd: tempRoot,
        env: {
          PATH: `${fakeBinDir}:${prevPath ?? ""}`,
          SMEVALS_RUN_DIR: runDir,
          SMEVALS_TASK: id,
          SMEVALS_TASK_FIXTURE: id,
          MAGPIE_INNER_GRADER_IMAGE: fakeImage,
          MAGPIE_INNER_GRADER_CONTAINERS_FILE: containersFile,
        },
        signal: abortController.signal,
      });
      // Wait for fake docker run to start.
      let runInfo: { pid: number; name: string } | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          runInfo = JSON.parse(
            await readFile(join(dockerStateDir, "last-run.json"), "utf8"),
          ) as { pid: number; name: string };
          break;
        } catch {
          await new Promise((r) => {
            setTimeout(r, 25);
          });
        }
      }
      expect(runInfo).toBeDefined();
      // Fake docker must share the outer checker's process group (not detached
      // to own PGID).
      const psOutput = await import("node:child_process").then(
        ({ execFileSync }) => {
          return execFileSync(
            "ps",
            ["-o", "pgid=", "-p", String(runInfo!.pid)],
            {
              encoding: "utf8",
            },
          ).trim();
        },
      );
      expect(Number.parseInt(psOutput, 10)).not.toBe(runInfo!.pid);
      abortController.abort();
      await checkerPromise;
      expect(_isPidAlive(runInfo!.pid)).toBe(false);
      await expect(
        lstat(join(dockerStateDir, `${runInfo!.name}.running`)),
      ).rejects.toThrow();

      // 4. Outer runner rejects if recorded grading container removal cannot
      // be confirmed.
      const stuckContainersFile = join(tempRoot, "stuck-containers.txt");
      const stuckContainerName = "magpie-grade-0123456789abcdef";
      await writeFile(
        join(dockerStateDir, `${stuckContainerName}.running`),
        "running",
      );
      await writeFile(stuckContainersFile, `${stuckContainerName}\n`, {
        mode: 0o600,
      });
      await expect(
        spawnNativeProcess({
          command: process.execPath,
          argv: ["-e", "process.exit(0);"],
          cwd: tempRoot,
          env: {
            PATH: `${fakeBinDir}:${prevPath ?? ""}`,
            FAKE_DOCKER_FAIL_RM: "1",
            MAGPIE_INNER_GRADER_CONTAINERS_FILE: stuckContainersFile,
          },
        }),
      ).rejects.toThrow(/container removal/i);
      await rm(join(dockerStateDir, `${stuckContainerName}.running`), {
        force: true,
      });
    } finally {
      process.env.PATH = prevPath;
      if (prevRmDelay === undefined) {
        delete process.env.FAKE_DOCKER_RM_DELAY_MS;
      } else {
        process.env.FAKE_DOCKER_RM_DELAY_MS = prevRmDelay;
      }
      if (prevFailRm === undefined) {
        delete process.env.FAKE_DOCKER_FAIL_RM;
      } else {
        process.env.FAKE_DOCKER_FAIL_RM = prevFailRm;
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
