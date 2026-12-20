import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GRADE_SCHEMA } from "../../evidence/schemas.ts";
import { loadFixture } from "../../fixtures/fixtures.ts";
import {
  buildSmevalsToolEnv,
  spawnNativeProcess,
} from "../../inner/smevalsCli.ts";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import { resolveCanonicalDockerMountTempRoot } from "../../supervisor/docker.ts";
import {
  createGradingStageRoot,
  ensureRecordedGradingStagingDirsRemoved,
  runInOfflineDockerGrader,
} from "../dockerGrader.ts";
import {
  appendBoundedStreamChunk,
  DEFAULT_GRADING_CEILING_MS,
  finalizeBoundedStream,
  formatCheckerResult,
  gradeFixture,
  snapshotFixture,
} from "../innerGrade.ts";
import type { GradeContainerRunner } from "../innerGrade.ts";
import {
  CHECKER_PATH,
  createDirSnapshotDriver,
  createTestContainerRunner,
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

/** Reads unique valid worker PIDs logged by a hanging test submission. */
async function _readRecordedWorkerPids(pidFile: string): Promise<number[]> {
  const raw = await readFile(pidFile, "utf8").catch(() => {
    return "";
  });
  const unique = new Set<number>();
  for (const line of raw.split("\n")) {
    const parsed = Number.parseInt(line.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 1) {
      unique.add(parsed);
    }
  }
  return [...unique];
}

async function _prepareHangingSnapshot(
  tempRoot: string,
  pidLogFile?: string,
): Promise<string> {
  const id = "csv-quoted-fields" as const;
  const hangContainer = join(tempRoot, "ctr-hang");
  const hangRun = join(tempRoot, "run-hang");
  await mkdir(hangRun, { mode: 0o700 });
  await stageMutableTree(id, hangContainer);
  const submissionSource =
    pidLogFile === undefined
      ? "export function parseRecord() { while (true) {} }\n"
      : [
          'import { appendFileSync } from "node:fs";',
          "export function parseRecord() {",
          `  appendFileSync(${JSON.stringify(pidLogFile)}, \`\${process.pid}\\n\`);`,
          "  while (true) {}",
          "}",
          "",
        ].join("\n");
  await writeFile(join(hangContainer, "src", "csv.js"), submissionSource, {
    mode: 0o644,
  });
  await chmod(join(hangContainer, "src", "csv.js"), 0o644);
  const map = new Map([["ctr-hang", hangContainer]]);
  await snapshotFixture({
    id,
    containerId: "ctr-hang",
    runDir: hangRun,
    driver: createDirSnapshotDriver(map),
    repoRoot: REPO_ROOT,
  });
  return hangRun;
}

describe("innerGrade fault classification", () => {
  it("treats hanging submission timeout as a measured task loss without leaking child workers", async () => {
    expect(DEFAULT_GRADING_CEILING_MS).toBe(60_000);
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-hang-")),
    );
    const pidLogFile = join(tempRoot, "worker-pids.txt");
    const killSpy = vi.spyOn(process, "kill");
    try {
      const hangRun = await _prepareHangingSnapshot(tempRoot, pidLogFile);
      const submissionStat = await lstat(
        join(hangRun, ".magpie-snapshot", "submission.bin"),
      );
      expect(submissionStat.isFile()).toBe(true);
      expect(submissionStat.mode & 0o777).toBe(0o600);

      const hangGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: createTestContainerRunner(),
        timeoutMs: 1_000,
        repoRoot: REPO_ROOT,
      });
      const recordedPids = await _readRecordedWorkerPids(pidLogFile);
      const leakedPids = recordedPids.filter((pid) => {
        return _isPidAlive(pid);
      });
      expect(recordedPids.length).toBeGreaterThanOrEqual(1);
      expect(leakedPids).toEqual([]);
      expect(GRADE_SCHEMA.safeParse(hangGrade).success).toBe(true);
      expect(hangGrade.complete).toBe(true);
      expect(hangGrade.timedPass).toBe(false);
      expect(hangGrade.verifierStatus).toBe("timeout");
      expect(hangGrade.outcome).toBe("fail");
      expect(hangGrade.reward).toBe(0);
      expect(hangGrade.reasonCodes).toContain("task_failed");
      const hangChecker = formatCheckerResult(hangGrade);
      expect(hangChecker.exitCode).toBe(1);
      expect(hangChecker.payload.score).toBe(0);
      // I9: historical worker PIDs are read-only observations, never SIGKILL targets.
      const killedHistoricalPids = killSpy.mock.calls.filter(
        ([pid, signal]) => {
          return (
            typeof pid === "number" &&
            recordedPids.includes(pid) &&
            signal !== 0
          );
        },
      );
      expect(killedHistoricalPids).toEqual([]);
    } finally {
      killSpy.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("classifies broken grader image, zero collection, and partial spoof as incomplete", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-faults-")),
    );
    try {
      const hangRun = await _prepareHangingSnapshot(tempRoot);
      const brokenImageRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: false,
          timedOut: false,
          exitCode: 125,
          tapOutput: "",
        };
      };
      const brokenGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: brokenImageRunner,
        repoRoot: REPO_ROOT,
      });
      expect(GRADE_SCHEMA.safeParse(brokenGrade).success).toBe(true);
      expect(brokenGrade.complete).toBe(false);
      expect(brokenGrade.timedPass).toBe(false);
      expect(brokenGrade.verifierStatus).toBe("error");
      expect(brokenGrade.outcome).toBe("incomplete");
      expect(brokenGrade.reward).toBeNull();
      expect(brokenGrade.reasonCodes).toContain("grader_failed");
      const brokenChecker = formatCheckerResult(brokenGrade);
      expect(brokenChecker.exitCode).toBe(2);
      expect(brokenChecker.payload.score).toBeUndefined();

      const zeroCollectRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: true,
          timedOut: false,
          exitCode: 0,
          tapOutput: "TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n",
        };
      };
      const zeroGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: zeroCollectRunner,
        repoRoot: REPO_ROOT,
      });
      expect(zeroGrade.complete).toBe(false);
      expect(zeroGrade.timedPass).toBe(false);
      expect(zeroGrade.outcome).toBe("incomplete");
      expect(zeroGrade.reasonCodes).toContain("no_tests_collected");

      const partialRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: true,
          timedOut: false,
          exitCode: 0,
          tapOutput:
            "TAP version 13\nok 1 - fake\n1..1\n# tests 1\n# suites 1\n# pass 1\n# fail 0\n",
        };
      };
      const partialGrade = await gradeFixture({
        id: "csv-quoted-fields",
        runDir: hangRun,
        runner: partialRunner,
        repoRoot: REPO_ROOT,
      });
      expect(partialGrade.timedPass).toBe(false);
      expect(partialGrade.complete).toBe(false);
      expect(partialGrade.reasonCodes).toContain("no_tests_collected");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("caps TAP helper stdout/stderr bytes and reports overflow cleanly (M3)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-cap-")),
    );
    try {
      const id = "csv-quoted-fields" as const;
      const fixture = await loadFixture(id, REPO_ROOT);
      const noisySubmission = Buffer.from(
        [
          "export function parseRecord(line) {",
          '  process.stdout.write("A".repeat(4096));',
          '  process.stderr.write("B".repeat(4096));',
          '  return line.split(",");',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const runner = createTestContainerRunner({ maxOutputBytes: 256 });
      const result = await runner({
        fixture,
        runDir: tempRoot,
        submissionBytes: noisySubmission,
        submissionMode: 0o644,
        timeoutMs: 10_000,
        nodePathInContainer: process.execPath,
      });
      expect(result.outputTruncated).toBe(true);
      expect(Buffer.byteLength(result.tapOutput, "utf8")).toBeLessThanOrEqual(
        256,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves UTF-8 character boundaries without exceeding the byte cap (R4)", async () => {
    const single = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(single, Buffer.from("A€", "utf8"), 3);
    expect(single.text).toBe("A");
    expect(single.bytes).toBe(1);
    expect(Buffer.byteLength(single.text, "utf8")).toBeLessThanOrEqual(3);
    expect(single.truncated).toBe(true);
    // Subsequent chunks after truncation must not append past the dropped character.
    appendBoundedStreamChunk(single, Buffer.from("B", "utf8"), 3);
    expect(single.text).toBe("A");
    expect(single.bytes).toBe(1);

    const splitFits = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(splitFits, Buffer.from([0x41, 0xe2]), 4);
    appendBoundedStreamChunk(splitFits, Buffer.from([0x82, 0xac]), 4);
    expect(splitFits.text).toBe("A€");
    expect(splitFits.bytes).toBe(4);
    expect(splitFits.truncated).toBe(false);

    const splitOver = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(splitOver, Buffer.from([0x41, 0xe2]), 3);
    appendBoundedStreamChunk(splitOver, Buffer.from([0x82, 0xac]), 3);
    expect(splitOver.text).toBe("A");
    expect(Buffer.byteLength(splitOver.text, "utf8")).toBeLessThanOrEqual(3);
    expect(splitOver.truncated).toBe(true);

    const emojiOver = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(emojiOver, Buffer.from("A😀", "utf8"), 4);
    expect(emojiOver.text).toBe("A");
    expect(Buffer.byteLength(emojiOver.text, "utf8")).toBeLessThanOrEqual(4);
    expect(emojiOver.truncated).toBe(true);

    const invalidUtf8 = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(invalidUtf8, Buffer.from([0xff, 0xff]), 3);
    expect(Buffer.byteLength(invalidUtf8.text, "utf8")).toBeLessThanOrEqual(3);
    expect(invalidUtf8.truncated).toBe(true);

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-utf8-cap-")),
    );
    try {
      const id = "csv-quoted-fields" as const;
      const fixture = await loadFixture(id, REPO_ROOT);
      const utf8Submission = Buffer.from(
        [
          "export function parseRecord(line) {",
          '  process.stdout.write("A\\u20AC");',
          '  return line.split(",");',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const runner = createTestContainerRunner({ maxOutputBytes: 3 });
      const result = await runner({
        fixture,
        runDir: tempRoot,
        submissionBytes: utf8Submission,
        submissionMode: 0o644,
        timeoutMs: 10_000,
        nodePathInContainer: process.execPath,
      });
      expect(result.outputTruncated).toBe(true);
      expect(Buffer.byteLength(result.tapOutput, "utf8")).toBeLessThanOrEqual(
        3,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("propagates surviving process-group cleanup failure from TAP helper (I7)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-pgfail-")),
    );
    const id = "csv-quoted-fields" as const;
    const containerDir = join(tempRoot, "ctr");
    const runDir = join(tempRoot, "run");
    await mkdir(runDir, { mode: 0o700 });
    await stageMutableTree(id, containerDir);
    await snapshotFixture({
      id,
      containerId: "ctr",
      runDir,
      driver: createDirSnapshotDriver(new Map([["ctr", containerDir]])),
      repoRoot: REPO_ROOT,
    });
    const realKill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid: number, signal?: string | number) => {
        if (pid < 0) {
          return true;
        }
        return realKill(pid, signal as never);
      });
    try {
      const grade = await gradeFixture({
        id,
        runDir,
        runner: createTestContainerRunner({ cleanupTimeoutMs: 100 }),
        repoRoot: REPO_ROOT,
      });
      expect(grade.complete).toBe(false);
      expect(grade.outcome).toBe("incomplete");
      expect(grade.reasonCodes).toContain("grader_failed");
    } finally {
      killSpy.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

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
      // 1. Checker's own timeout must await docker rm -f + inspect confirmation.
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
      // Container marker MUST already be removed before runInOfflineDockerGrader returned!
      await expect(
        lstat(join(dockerStateDir, `${lastRun1.name}.running`)),
      ).rejects.toThrow();

      // 2. If container removal fails on timeout, cleanupFailed MUST be true -> incomplete grade.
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

      // 3. Outer abort via spawnNativeProcess kills non-detached docker client AND removes container.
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
      // Fake docker must share the outer checker's process group (not detached to own PGID).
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

      // 4. Outer runner rejects if recorded grading container removal cannot be confirmed.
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
      // Confirm host staging directory and hidden test exist before outer abort.
      expect(
        (
          await lstat(join(runInfo!.workDirHost, "test", "hidden.test.mjs"))
        ).isFile(),
      ).toBe(true);

      // Abort triggers TERM, fake docker rm takes 2.6s (> 2s grace) -> KILL skips checker finally.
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
      // Simulate Linux parent with private TMPDIR override and sterile child env.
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

      // 2. Direct-child containment still rejects paths outside the shared root.
      const outsideStagingFile = join(emptyHome, "outside-staging.txt");
      const escapedDir = join(tempRoot, `magpie-grade-${id}-outside01`);
      await mkdir(escapedDir, { mode: 0o700 });
      await writeFile(outsideStagingFile, `${escapedDir}\n`, { mode: 0o600 });
      expect(
        await ensureRecordedGradingStagingDirsRemoved(outsideStagingFile),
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

      // 4. Symlinked parent TMPDIR resolves to one canonical root and cleans leftovers.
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
        await ensureRecordedGradingStagingDirsRemoved(leftoverFile, {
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

  it("finalizes incomplete trailing UTF-8 at EOF with replacement char or truncation (F6)", async () => {
    // 1. Unit test: `41 E2` under a 100-byte cap emits `A\uFFFD` with `truncated: false`.
    const generousCap = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(generousCap, Buffer.from([0x41, 0xe2]), 100);
    finalizeBoundedStream(generousCap, 100);
    expect(generousCap.text).toBe("A\uFFFD");
    expect(generousCap.bytes).toBe(4);
    expect(Buffer.byteLength(generousCap.text, "utf8")).toBe(4);
    expect(generousCap.truncated).toBe(false);

    // 2. Unit test: exact-fit 4-byte cap fits `A` (1 byte) + `\uFFFD` (3 bytes).
    const exactFit = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(exactFit, Buffer.from([0x41, 0xe2]), 4);
    finalizeBoundedStream(exactFit, 4);
    expect(exactFit.text).toBe("A\uFFFD");
    expect(exactFit.bytes).toBe(4);
    expect(exactFit.truncated).toBe(false);

    // 3. Unit test: tight 3-byte and 2-byte caps discard trailing `E2` and set `truncated: true`.
    const tightThree = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(tightThree, Buffer.from([0x41, 0xe2]), 3);
    finalizeBoundedStream(tightThree, 3);
    expect(tightThree.text).toBe("A");
    expect(tightThree.bytes).toBe(1);
    expect(tightThree.truncated).toBe(true);

    const tightTwo = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(tightTwo, Buffer.from([0x41, 0xe2]), 2);
    finalizeBoundedStream(tightTwo, 2);
    expect(tightTwo.text).toBe("A");
    expect(tightTwo.bytes).toBe(1);
    expect(tightTwo.truncated).toBe(true);

    // 4. Real child-process EOF through `runInOfflineDockerGrader` finalizes `41 E2`.
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-f6-utf8-eof-")),
    );
    const fakeBinDir = join(tempRoot, "bin");
    const fakeDockerPath = join(fakeBinDir, "docker");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await writeFile(
      fakeDockerPath,
      [
        `#!${process.execPath}`,
        'process.stderr.write("__MAGPIE_GRADER_READY__\\n");',
        "process.stdout.write(Buffer.from([0x41, 0xe2]));",
        "process.exit(0);",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeDockerPath, 0o755);

    const prevPath = process.env.PATH;
    try {
      const fixture = await loadFixture("csv-quoted-fields", REPO_ROOT);
      process.env.PATH = `${fakeBinDir}:${prevPath ?? ""}`;
      const dockerResult = await runInOfflineDockerGrader({
        fixture,
        runDir: tempRoot,
        submissionBytes: Buffer.from("export function parseRecord() {}\n"),
        submissionMode: 0o644,
        timeoutMs: 10_000,
        imageDigest: `node@sha256:${"d".repeat(64)}`,
        nodePathInContainer: process.execPath,
      });
      expect(dockerResult.tapOutput).toBe("A\uFFFD");
      expect(dockerResult.outputTruncated).toBe(false);
    } finally {
      process.env.PATH = prevPath;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces mode 0700 on dedicated macOS cache root even via explicit stagingMountRoot while preserving Linux temp permissions (I4)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-i4-darwin-mode-")),
    );
    const fakeHome = join(tempRoot, "fake-home");
    const darwinCacheRoot = join(
      fakeHome,
      ".cache",
      "avandar-magpie-docker-tmp",
    );
    const linuxTmpDir = join(tempRoot, "linux-shared-tmp");
    try {
      await mkdir(darwinCacheRoot, { recursive: true, mode: 0o755 });
      await chmod(darwinCacheRoot, 0o755);
      expect((await lstat(darwinCacheRoot)).mode & 0o777).toBe(0o755);

      const explicitDarwinRoot = resolveCanonicalDockerMountTempRoot({
        platform: "darwin",
        home: fakeHome,
      });
      expect(explicitDarwinRoot).toBe(darwinCacheRoot);

      const darwinStageRoot = await createGradingStageRoot(
        "csv-quoted-fields",
        explicitDarwinRoot,
        { platform: "darwin", home: fakeHome },
      );
      expect(dirname(darwinStageRoot)).toBe(darwinCacheRoot);
      expect((await lstat(darwinStageRoot)).mode & 0o777).toBe(0o755);
      // Widened macOS cache root must be tightened back to 0700 even on the explicit-root path.
      expect((await lstat(darwinCacheRoot)).mode & 0o777).toBe(0o700);

      // General-purpose Linux temp parents must preserve their existing permissions.
      await mkdir(linuxTmpDir, { mode: 0o755 });
      await chmod(linuxTmpDir, 0o755);
      const explicitLinuxRoot = resolveCanonicalDockerMountTempRoot({
        platform: "linux",
        osTmpDir: linuxTmpDir,
      });
      const linuxStageRoot = await createGradingStageRoot(
        "csv-quoted-fields",
        explicitLinuxRoot,
        { platform: "linux", osTmpDir: linuxTmpDir },
      );
      expect(dirname(linuxStageRoot)).toBe(linuxTmpDir);
      expect((await lstat(linuxTmpDir)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves exact canonical pathnames including trailing spaces in resolveCanonicalDockerMountTempRoot (M1)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-m1-trailing-space-")),
    );
    const siblingTrimmed = join(tempRoot, "grading scratch");
    const trailingSpaceDir = join(tempRoot, "grading scratch ");
    const symlinkToTrailing = join(tempRoot, "tmp-trailing-link");
    try {
      await mkdir(siblingTrimmed, { mode: 0o700 });
      await mkdir(trailingSpaceDir, { mode: 0o700 });
      await symlink(trailingSpaceDir, symlinkToTrailing);

      const resolvedDirect = resolveCanonicalDockerMountTempRoot({
        platform: "linux",
        osTmpDir: trailingSpaceDir,
      });
      expect(resolvedDirect).toBe(trailingSpaceDir);

      const resolvedFromLink = resolveCanonicalDockerMountTempRoot({
        platform: "linux",
        osTmpDir: symlinkToTrailing,
      });
      expect(resolvedFromLink).toBe(trailingSpaceDir);

      // Verify staging and recorded cleanup succeed under the trailing-space root.
      const stageRoot = await createGradingStageRoot(
        "csv-quoted-fields",
        resolvedDirect,
        { platform: "linux", osTmpDir: trailingSpaceDir },
      );
      expect(dirname(stageRoot)).toBe(trailingSpaceDir);
      const stagingDirsFile = join(tempRoot, "staging-dirs.txt");
      await writeFile(stagingDirsFile, `${stageRoot}\n`, { mode: 0o600 });
      expect(
        await ensureRecordedGradingStagingDirsRemoved(stagingDirsFile, {
          stagingMountRoot: resolvedDirect,
        }),
      ).toBe(true);
      await expect(lstat(stageRoot)).rejects.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked dedicated macOS cache leaf before exporting or staging while preserving unrelated shared roots (R5-3)", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-r5-3-darwin-symlink-")),
    );
    const fakeHome = join(tempRoot, "fake-home");
    const danglingHome = join(tempRoot, "dangling-home");
    const sharedTarget = join(tempRoot, "shared-target");
    const unrelatedDarwinRoot = join(tempRoot, "unrelated-darwin-root");
    const linuxTmpDir = join(tempRoot, "linux-shared-tmp");
    const emptyHome = join(tempRoot, "empty-home");
    const uvCacheDir = join(tempRoot, "uv-cache");
    const darwinCacheLeaf = join(
      fakeHome,
      ".cache",
      "avandar-magpie-docker-tmp",
    );
    const danglingLeaf = join(
      danglingHome,
      ".cache",
      "avandar-magpie-docker-tmp",
    );
    try {
      await Promise.all([
        mkdir(join(fakeHome, ".cache"), { recursive: true, mode: 0o700 }),
        mkdir(join(danglingHome, ".cache"), { recursive: true, mode: 0o700 }),
        mkdir(sharedTarget, { mode: 0o755 }),
        mkdir(unrelatedDarwinRoot, { mode: 0o755 }),
        mkdir(linuxTmpDir, { mode: 0o755 }),
        mkdir(emptyHome, { mode: 0o700 }),
        mkdir(uvCacheDir, { mode: 0o700 }),
      ]);
      await chmod(sharedTarget, 0o755);
      await chmod(unrelatedDarwinRoot, 0o755);
      await chmod(linuxTmpDir, 0o755);
      await symlink(sharedTarget, darwinCacheLeaf);
      await symlink(join(tempRoot, "missing-target"), danglingLeaf);

      // Parent env resolution must reject a symlinked dedicated macOS cache leaf before exporting.
      expect(() => {
        resolveCanonicalDockerMountTempRoot({
          platform: "darwin",
          home: fakeHome,
        });
      }).toThrow(/symlink|regular/i);
      expect(() => {
        buildSmevalsToolEnv({
          emptyHome,
          uvCacheDir,
          dockerMountTempRootOptions: { platform: "darwin", home: fakeHome },
        });
      }).toThrow(/symlink|regular/i);
      expect(() => {
        buildSmevalsToolEnv({
          emptyHome,
          uvCacheDir,
          dockerMountTempRootOptions: {
            platform: "darwin",
            home: danglingHome,
          },
        });
      }).toThrow(/symlink|regular/i);

      // Staging must reject both the symlinked leaf and its resolved target before creating files.
      await expect(
        createGradingStageRoot("csv-quoted-fields", sharedTarget, {
          platform: "darwin",
          home: fakeHome,
        }),
      ).rejects.toThrow(/symlink|regular/i);
      await expect(
        createGradingStageRoot("csv-quoted-fields", darwinCacheLeaf, {
          platform: "darwin",
          home: fakeHome,
        }),
      ).rejects.toThrow(/symlink|regular/i);
      await expect(
        createGradingStageRoot("csv-quoted-fields", undefined, {
          platform: "darwin",
          home: fakeHome,
        }),
      ).rejects.toThrow(/symlink|regular/i);
      await expect(
        createGradingStageRoot("csv-quoted-fields", danglingLeaf, {
          platform: "darwin",
          home: danglingHome,
        }),
      ).rejects.toThrow(/symlink|regular/i);
      expect(await readdir(sharedTarget)).toEqual([]);
      expect((await lstat(sharedTarget)).mode & 0o777).toBe(0o755);

      // Unrelated shared Linux and explicit roots preserve their existing permissions.
      const linuxStageRoot = await createGradingStageRoot(
        "csv-quoted-fields",
        linuxTmpDir,
        { platform: "linux", osTmpDir: linuxTmpDir },
      );
      expect(dirname(linuxStageRoot)).toBe(linuxTmpDir);
      expect((await lstat(linuxTmpDir)).mode & 0o777).toBe(0o755);

      const unrelatedStageRoot = await createGradingStageRoot(
        "csv-quoted-fields",
        unrelatedDarwinRoot,
        { platform: "darwin", home: fakeHome },
      );
      expect(dirname(unrelatedStageRoot)).toBe(unrelatedDarwinRoot);
      expect((await lstat(unrelatedDarwinRoot)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
