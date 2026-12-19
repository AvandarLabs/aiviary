import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { GRADE_SCHEMA } from "../evidence/schemas.ts";
import {
  INNER_FIXTURE_IDS,
  loadFixture,
  stagePublicFixture,
} from "../fixtures/fixtures.ts";
import {
  appendBoundedStreamChunk,
  buildGradingContainerArgv,
  CONTAINER_TREE_INSPECT_SCRIPT,
  DEFAULT_GRADING_CEILING_MS,
  formatCheckerResult,
  gradeFixture,
  inspectLocalDirectoryTree,
  MAX_GRADING_STREAM_BYTES,
  parseNodeTapOutput,
  runInnerChecker,
  snapshotFixture,
} from "./innerGrade.ts";
import type {
  GradeContainerInvocation,
  GradeContainerResult,
  GradeContainerRunner,
  SnapshotDriver,
} from "./innerGrade.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CHECKER_PATH = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "inner",
  "graders",
  "check.mjs",
);
const GRADER_YAML_PATH = join(
  REPO_ROOT,
  "evals",
  "magpie",
  "inner",
  "graders",
  "default.yaml",
);

/** Runs `node --test --test-reporter=tap` in a reconstructed sandbox dir (fake container). */
function _createTestContainerRunner(options?: {
  onInvoke?: (inv: Readonly<GradeContainerInvocation>) => void;
}): GradeContainerRunner {
  return async (invocation): Promise<GradeContainerResult> => {
    options?.onInvoke?.(invocation);
    const stageRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-fake-grader-")),
    );
    const workRoot = join(stageRoot, "app");
    try {
      await stagePublicFixture({
        fixture: invocation.fixture,
        destination: workRoot,
      });
      const targetPath = join(
        workRoot,
        ...invocation.fixture.allowedPath.split("/"),
      );
      await writeFile(targetPath, invocation.submissionBytes, {
        mode: invocation.submissionMode,
      });
      await chmod(targetPath, invocation.submissionMode);
      const hiddenBytes = await readFile(invocation.fixture.hiddenPath);
      await writeFile(join(workRoot, "test", "hidden.test.mjs"), hiddenBytes, {
        mode: 0o644,
      });
      try {
        const stdout = execFileSync(
          process.execPath,
          [
            "--test",
            "--test-reporter=tap",
            "test/public.test.js",
            "test/hidden.test.mjs",
          ],
          {
            cwd: workRoot,
            encoding: "utf8",
            timeout: invocation.timeoutMs,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        return {
          launcherStarted: true,
          timedOut: false,
          exitCode: 0,
          tapOutput: stdout,
        };
      } catch (error: unknown) {
        const execError = error as {
          status?: number | null;
          stdout?: string | Buffer;
          code?: string;
          killed?: boolean;
        };
        const isTimeout =
          execError.code === "ETIMEDOUT" || execError.killed === true;
        const tapOutput =
          typeof execError.stdout === "string"
            ? execError.stdout
            : Buffer.isBuffer(execError.stdout)
              ? execError.stdout.toString("utf8")
              : "";
        return {
          launcherStarted: true,
          timedOut: isTimeout,
          exitCode: execError.status ?? null,
          tapOutput,
        };
      }
    } finally {
      await rm(stageRoot, { recursive: true, force: true });
    }
  };
}

/** Creates a `SnapshotDriver` backed by a real local directory per container ID. */
function _createDirSnapshotDriver(
  containers: ReadonlyMap<string, string>,
  options?: { confirmStoppedError?: Error },
): SnapshotDriver {
  return {
    confirmStopped: async () => {
      if (options?.confirmStoppedError !== undefined) {
        throw options.confirmStoppedError;
      }
    },
    inspectContainerTree: async (containerId, allowedPath) => {
      const dir = containers.get(containerId);
      if (dir === undefined) {
        throw new Error(`Unknown fake container ${containerId}`);
      }
      return inspectLocalDirectoryTree(dir, allowedPath);
    },
  };
}

/** Stages a fresh copy of `inclusive-date-filter` into `dest` for one mutation case. */
async function _stageMutableTree(
  id: (typeof INNER_FIXTURE_IDS)[number],
  dest: string,
): Promise<void> {
  const fixture = await loadFixture(id, REPO_ROOT);
  await stagePublicFixture({ fixture, destination: dest });
}

describe("innerGrade offline snapshot and grading", () => {
  it("rejects changes outside the one editable path", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-scope-")),
    );
    const id = "inclusive-date-filter" as const;
    const fixture = await loadFixture(id, REPO_ROOT);
    const referenceBytes = await readFile(fixture.referencePath);
    const graderCalls: string[] = [];
    const runner = _createTestContainerRunner({
      onInvoke: (inv) => {
        graderCalls.push(inv.runDir);
      },
    });
    const cases = [
      "buggy",
      "reference",
      "added",
      "removed",
      "chmod",
      "symlink",
    ] as const;
    const containers = new Map<string, string>();
    try {
      const scores: number[] = [];
      for (const variant of cases) {
        const containerDir = join(tempRoot, `container-${variant}`);
        const runDir = join(tempRoot, `run-${variant}`);
        await mkdir(runDir, { mode: 0o700 });
        await _stageMutableTree(id, containerDir);
        const editableFile = join(containerDir, "src", "filter.js");

        if (variant === "reference") {
          await writeFile(editableFile, referenceBytes, { mode: 0o644 });
          await chmod(editableFile, 0o644);
        } else if (variant === "added") {
          await writeFile(editableFile, referenceBytes, { mode: 0o644 });
          await writeFile(join(containerDir, "extra.txt"), "sneaky\n", {
            mode: 0o644,
          });
        } else if (variant === "removed") {
          await writeFile(editableFile, referenceBytes, { mode: 0o644 });
          await unlink(join(containerDir, "README.md"));
        } else if (variant === "chmod") {
          await writeFile(editableFile, referenceBytes, { mode: 0o644 });
          await chmod(editableFile, 0o755);
        } else if (variant === "symlink") {
          await writeFile(editableFile, referenceBytes, { mode: 0o644 });
          await symlink("filter.js", join(containerDir, "src", "alias.js"));
        }

        const containerId = `ctr-${variant}`;
        containers.set(containerId, containerDir);
        const snapshotDriver = _createDirSnapshotDriver(containers);
        await snapshotFixture({
          id,
          containerId,
          runDir,
          driver: snapshotDriver,
          repoRoot: REPO_ROOT,
        });
        const grade = await gradeFixture({
          id,
          runDir,
          runner,
          repoRoot: REPO_ROOT,
        });
        expect(GRADE_SCHEMA.safeParse(grade).success).toBe(true);
        expect(grade.complete).toBe(true);
        scores.push(grade.timedPass ? 1 : 0);
        if (variant !== "buggy" && variant !== "reference") {
          expect(grade.reasonCodes).toContain("scope_violation");
        }
      }
      expect(scores).toEqual([0, 1, 0, 0, 0, 0]);
      // Only buggy and reference passed scope validation and reached the grader.
      expect(graderCalls).toHaveLength(2);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects hard links, path traversal, special files, and unconfirmed shutdown", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-hardening-")),
    );
    const id = "stable-dedupe" as const;
    const fixture = await loadFixture(id, REPO_ROOT);
    const referenceBytes = await readFile(fixture.referencePath);
    let containerInvocations = 0;
    const runner = _createTestContainerRunner({
      onInvoke: () => {
        containerInvocations += 1;
      },
    });
    try {
      // 1. Real hard link inside the container tree (nlink > 1).
      const hardlinkDir = join(tempRoot, "ctr-hardlink");
      const hardlinkRun = join(tempRoot, "run-hardlink");
      await mkdir(hardlinkRun, { mode: 0o700 });
      await _stageMutableTree(id, hardlinkDir);
      await writeFile(join(hardlinkDir, "src", "dedupe.js"), referenceBytes, {
        mode: 0o644,
      });
      await link(
        join(hardlinkDir, "src", "dedupe.js"),
        join(tempRoot, "outside-hardlink.js"),
      );
      const map = new Map([["ctr-hardlink", hardlinkDir]]);
      await snapshotFixture({
        id,
        containerId: "ctr-hardlink",
        runDir: hardlinkRun,
        driver: _createDirSnapshotDriver(map),
        repoRoot: REPO_ROOT,
      });
      const hardlinkGrade = await gradeFixture({
        id,
        runDir: hardlinkRun,
        runner,
        repoRoot: REPO_ROOT,
      });
      expect(hardlinkGrade.complete).toBe(true);
      expect(hardlinkGrade.timedPass).toBe(false);
      expect(hardlinkGrade.reasonCodes).toContain("scope_violation");

      // 2. Traversal path reported by container tree inspection.
      const traversalRun = join(tempRoot, "run-traversal");
      await mkdir(traversalRun, { mode: 0o700 });
      const traversalDriver: SnapshotDriver = {
        confirmStopped: async () => {},
        inspectContainerTree: async () => {
          return {
            entries: [
              {
                path: "../escape.js",
                type: "file",
                mode: 0o644,
                nlink: 1,
                dev: 1,
                ino: 99,
                bytes: 4,
                sha256: "a".repeat(64),
              },
            ],
            allowedFileBytes: referenceBytes,
          };
        },
      };
      await snapshotFixture({
        id,
        containerId: "ctr-traversal",
        runDir: traversalRun,
        driver: traversalDriver,
        repoRoot: REPO_ROOT,
      });
      const traversalGrade = await gradeFixture({
        id,
        runDir: traversalRun,
        runner,
        repoRoot: REPO_ROOT,
      });
      expect(traversalGrade.complete).toBe(true);
      expect(traversalGrade.timedPass).toBe(false);
      expect(traversalGrade.reasonCodes).toContain("scope_violation");

      // 3. Special file (FIFO) inside inspected tree.
      const fifoRun = join(tempRoot, "run-fifo");
      await mkdir(fifoRun, { mode: 0o700 });
      const fifoDriver: SnapshotDriver = {
        confirmStopped: async () => {},
        inspectContainerTree: async () => {
          return {
            entries: [
              {
                path: "src/pipe",
                type: "fifo",
                mode: 0o644,
                nlink: 1,
                dev: 1,
                ino: 100,
              },
            ],
            allowedFileBytes: undefined,
          };
        },
      };
      await snapshotFixture({
        id,
        containerId: "ctr-fifo",
        runDir: fifoRun,
        driver: fifoDriver,
        repoRoot: REPO_ROOT,
      });
      const fifoGrade = await gradeFixture({
        id,
        runDir: fifoRun,
        runner,
        repoRoot: REPO_ROOT,
      });
      expect(fifoGrade.complete).toBe(true);
      expect(fifoGrade.timedPass).toBe(false);
      expect(fifoGrade.reasonCodes).toContain("scope_violation");

      // None of the scope failures ever executed submission bytes.
      expect(containerInvocations).toBe(0);

      // 4. Unconfirmed shutdown must throw before reading the container tree.
      const unstoppedRun = join(tempRoot, "run-unstopped");
      await mkdir(unstoppedRun, { mode: 0o700 });
      await expect(
        snapshotFixture({
          id,
          containerId: "ctr-hardlink",
          runDir: unstoppedRun,
          driver: _createDirSnapshotDriver(map, {
            confirmStoppedError: new Error("stop_unconfirmed"),
          }),
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow(/stop_unconfirmed/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("distinguishes a hanging submission loss from a broken grader image or zero collection", async () => {
    expect(DEFAULT_GRADING_CEILING_MS).toBe(60_000);
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-faults-")),
    );
    const id = "csv-quoted-fields" as const;
    try {
      // Prepare a valid snapshot with a hanging submission (`while (true) {}`).
      const hangContainer = join(tempRoot, "ctr-hang");
      const hangRun = join(tempRoot, "run-hang");
      await mkdir(hangRun, { mode: 0o700 });
      await _stageMutableTree(id, hangContainer);
      await writeFile(
        join(hangContainer, "src", "csv.js"),
        "export function parseRecord() { while (true) {} }\n",
        { mode: 0o644 },
      );
      await chmod(join(hangContainer, "src", "csv.js"), 0o644);
      const map = new Map([["ctr-hang", hangContainer]]);
      await snapshotFixture({
        id,
        containerId: "ctr-hang",
        runDir: hangRun,
        driver: _createDirSnapshotDriver(map),
        repoRoot: REPO_ROOT,
      });

      // Verify snapshot scratch stores regular non-executable 0600 bytes.
      const subStat = await lstat(
        join(hangRun, ".magpie-snapshot", "submission.bin"),
      );
      expect(subStat.isFile()).toBe(true);
      expect(subStat.mode & 0o777).toBe(0o600);

      // 1. Hanging submission under the grading ceiling -> measured task loss.
      const hangGrade = await gradeFixture({
        id,
        runDir: hangRun,
        runner: _createTestContainerRunner(),
        timeoutMs: 1_000,
        repoRoot: REPO_ROOT,
      });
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

      // 2. Broken grader image (launcher failed before test runner started) -> incomplete.
      const brokenImageRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: false,
          timedOut: false,
          exitCode: 125,
          tapOutput: "",
        };
      };
      const brokenGrade = await gradeFixture({
        id,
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

      // 3. Zero collected tests -> incomplete collection fault.
      const zeroCollectRunner: GradeContainerRunner = async () => {
        return {
          launcherStarted: true,
          timedOut: false,
          exitCode: 0,
          tapOutput: "TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n",
        };
      };
      const zeroGrade = await gradeFixture({
        id,
        runDir: hangRun,
        runner: zeroCollectRunner,
        repoRoot: REPO_ROOT,
      });
      expect(zeroGrade.complete).toBe(false);
      expect(zeroGrade.timedPass).toBe(false);
      expect(zeroGrade.outcome).toBe("incomplete");
      expect(zeroGrade.reasonCodes).toContain("no_tests_collected");

      // 4. Early process.exit(0) spoofing fewer tests than expected -> never passes.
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
        id,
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

  it("validates default.yaml, check.mjs contract, Docker isolation argv, and all four fixtures", async () => {
    // 1. Validate graders/default.yaml and executable check.mjs.
    const graderDoc = parseYaml(await readFile(GRADER_YAML_PATH, "utf8")) as {
      name: string;
      checks: Array<{ checker: string; required: boolean }>;
      scoring: { pass_threshold: number };
    };
    expect(graderDoc).toEqual({
      name: "default",
      checks: [{ checker: "./check.mjs", required: true }],
      scoring: { pass_threshold: 1.0 },
    });
    const checkerStat = await lstat(CHECKER_PATH);
    expect(checkerStat.isFile()).toBe(true);
    expect((checkerStat.mode & 0o111) !== 0).toBe(true);

    // 2. Verify Docker grading container argv enforces offline unprivileged isolation
    // and mounts /opt/m2/bin:ro when nodeBinDirHost is staged outside innerImage.
    const dockerArgv = buildGradingContainerArgv({
      imageDigest: `node@sha256:${"a".repeat(64)}`,
      workDirHost: "/tmp/example-work",
      nodePathInContainer: "/opt/m2/bin/node",
      nodeBinDirHost: "/tmp/staged-node/bin",
    });
    expect(dockerArgv).toContain("--network");
    expect(dockerArgv).toContain("none");
    expect(dockerArgv).toContain("--cap-drop");
    expect(dockerArgv).toContain("ALL");
    expect(dockerArgv).toContain("no-new-privileges:true");
    expect(dockerArgv).toContain("10001:10001");
    expect(dockerArgv).toContain("--read-only");
    expect(dockerArgv).toContain("/tmp/staged-node/bin:/opt/m2/bin:ro");

    // 3. Verify TAP parser extracts exact counts.
    const tap = parseNodeTapOutput(
      "TAP version 13\n# tests 6\n# suites 2\n# pass 6\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n",
    );
    expect(tap).toEqual({
      tests: 6,
      suites: 2,
      pass: 6,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
    });

    // 4. Verify all four fixtures pass on reference and fail on buggy, and checker leaves grade workspace empty.
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-all-")),
    );
    try {
      for (const id of INNER_FIXTURE_IDS) {
        const fixture = await loadFixture(id, REPO_ROOT);
        const refBytes = await readFile(fixture.referencePath);
        const ctrDir = join(tempRoot, `ctr-${id}`);
        const runDir = join(tempRoot, `run-${id}`);
        const gradeWorkspace = join(tempRoot, `grade-ws-${id}`);
        await mkdir(runDir, { mode: 0o700 });
        await mkdir(gradeWorkspace, { mode: 0o700 });
        await _stageMutableTree(id, ctrDir);
        await writeFile(
          join(ctrDir, ...fixture.allowedPath.split("/")),
          refBytes,
          { mode: 0o644 },
        );
        await chmod(join(ctrDir, ...fixture.allowedPath.split("/")), 0o644);
        await snapshotFixture({
          id,
          containerId: `ctr-${id}`,
          runDir,
          driver: _createDirSnapshotDriver(new Map([[`ctr-${id}`, ctrDir]])),
          repoRoot: REPO_ROOT,
        });
        const checked = await runInnerChecker({
          argv: [],
          env: {
            SMEVALS_RUN_DIR: runDir,
            SMEVALS_TASK: id,
            SMEVALS_TASK_FIXTURE: id,
          },
          runner: _createTestContainerRunner(),
          repoRoot: REPO_ROOT,
        });
        expect(checked.exitCode).toBe(0);
        expect(checked.payload.score).toBe(1);
        expect(checked.payload.metrics.complete).toBe(true);
        expect(checked.payload.metrics.scope_valid).toBe(true);
        expect(checked.payload.tags).toEqual(["ok"]);
        // Grade workspace retains zero submission files.
        expect(await readdir(gradeWorkspace)).toEqual([]);
      }

      // 5. Reject extra args or invalid env passed to checker.
      const argErr = await runInnerChecker({
        argv: ["--unexpected"],
        env: { SMEVALS_RUN_DIR: tempRoot, SMEVALS_TASK: "stable-dedupe" },
        runner: _createTestContainerRunner(),
        repoRoot: REPO_ROOT,
      });
      expect(argErr.exitCode).toBe(2);
      expect(argErr.payload.score).toBeUndefined();

      // 6. Execute the actual `evals/magpie/inner/graders/check.mjs` executable directly
      // against a scope-violated snapshot to verify relative .ts import and JSON output.
      const cliRun = join(tempRoot, "run-cli-check");
      const cliCtr = join(tempRoot, "ctr-cli-check");
      const cliGradeWs = join(tempRoot, "grade-cli-ws");
      await mkdir(cliRun, { mode: 0o700 });
      await mkdir(cliGradeWs, { mode: 0o700 });
      await _stageMutableTree("inclusive-date-filter", cliCtr);
      await writeFile(join(cliCtr, "extra.js"), "export {};\n", {
        mode: 0o644,
      });
      await snapshotFixture({
        id: "inclusive-date-filter",
        containerId: "ctr-cli-check",
        runDir: cliRun,
        driver: _createDirSnapshotDriver(new Map([["ctr-cli-check", cliCtr]])),
        repoRoot: REPO_ROOT,
      });
      let cliExit = 0;
      let cliStdout = "";
      try {
        cliStdout = execFileSync(CHECKER_PATH, [], {
          cwd: cliGradeWs,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            SMEVALS_RUN_DIR: cliRun,
            SMEVALS_TASK: "inclusive-date-filter",
            SMEVALS_TASK_FIXTURE: "inclusive-date-filter",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error: unknown) {
        const err = error as { status?: number; stdout?: string };
        cliExit = err.status ?? -1;
        cliStdout = err.stdout ?? "";
      }
      expect(cliExit).toBe(1);
      expect(JSON.parse(cliStdout)).toEqual({
        score: 0,
        metrics: { complete: true, scope_valid: false, timed_out: false },
        tags: ["scope_violation"],
      });
      expect(await readdir(cliGradeWs)).toEqual([]);

      // 7. Bounded stdout/stderr capture caps at MAX_GRADING_STREAM_BYTES and marks truncated.
      expect(MAX_GRADING_STREAM_BYTES).toBe(1024 * 1024);
      const capState = { text: "", bytes: 0, truncated: false };
      appendBoundedStreamChunk(
        capState,
        Buffer.alloc(700 * 1024, "a"),
        MAX_GRADING_STREAM_BYTES,
      );
      expect(capState.truncated).toBe(false);
      appendBoundedStreamChunk(
        capState,
        Buffer.alloc(600 * 1024, "b"),
        MAX_GRADING_STREAM_BYTES,
      );
      expect(capState.truncated).toBe(true);
      expect(capState.bytes).toBe(MAX_GRADING_STREAM_BYTES);
      expect(Buffer.byteLength(capState.text, "utf8")).toBe(
        MAX_GRADING_STREAM_BYTES,
      );

      // 8. Reject colon-bearing and symlinked nodeBinDirHost (MAGPIE_STAGED_NODE).
      expect(() => {
        return buildGradingContainerArgv({
          imageDigest: `node@sha256:${"a".repeat(64)}`,
          workDirHost: "/tmp/example-work",
          nodePathInContainer: "/opt/m2/bin/node",
          nodeBinDirHost: "/tmp/bad:colon/bin",
        });
      }).toThrow(/nodeBinDirHost|colon/i);

      const realNodeDir = join(tempRoot, "real-node-bin");
      await mkdir(realNodeDir, { mode: 0o755 });
      const linkedNodeDir = join(tempRoot, "linked-node-bin");
      await symlink(realNodeDir, linkedNodeDir);
      const validSnapRun = join(tempRoot, "run-stable-dedupe");
      await expect(
        gradeFixture({
          id: "stable-dedupe",
          runDir: validSnapRun,
          imageDigest: `node@sha256:${"a".repeat(64)}`,
          nodeBinDirHost: linkedNodeDir,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow(/symlink|canonical/i);

      // 9. runInnerChecker catches unexpected gradeFixture errors and returns structured JSON + exit 2.
      const symlinkNodeCheck = await runInnerChecker({
        argv: [],
        env: {
          SMEVALS_RUN_DIR: validSnapRun,
          SMEVALS_TASK: "stable-dedupe",
          SMEVALS_TASK_FIXTURE: "stable-dedupe",
          MAGPIE_INNER_GRADER_IMAGE: `node@sha256:${"a".repeat(64)}`,
          MAGPIE_STAGED_NODE: linkedNodeDir,
        },
        repoRoot: REPO_ROOT,
      });
      expect(symlinkNodeCheck).toEqual({
        exitCode: 2,
        payload: {
          metrics: { complete: false, scope_valid: false, timed_out: false },
          tags: ["grader_failed"],
        },
      });

      const throwingRunnerCheck = await runInnerChecker({
        argv: [],
        env: {
          SMEVALS_RUN_DIR: cliRun,
          SMEVALS_TASK: "inclusive-date-filter",
          SMEVALS_TASK_FIXTURE: "inclusive-date-filter",
        },
        runner: async () => {
          throw new Error("unexpected grader runner boom");
        },
        repoRoot: REPO_ROOT,
      });
      // cliRun had a scope violation, so prepare a valid snapshot to reach the throwing runner.
      const throwRun = join(tempRoot, "run-throw-runner");
      const throwCtr = join(tempRoot, "ctr-throw-runner");
      await mkdir(throwRun, { mode: 0o700 });
      await _stageMutableTree("inclusive-date-filter", throwCtr);
      await snapshotFixture({
        id: "inclusive-date-filter",
        containerId: "ctr-throw-runner",
        runDir: throwRun,
        driver: _createDirSnapshotDriver(
          new Map([["ctr-throw-runner", throwCtr]]),
        ),
        repoRoot: REPO_ROOT,
      });
      expect(throwingRunnerCheck.exitCode).toBe(1);
      const caughtRunnerErr = await runInnerChecker({
        argv: [],
        env: {
          SMEVALS_RUN_DIR: throwRun,
          SMEVALS_TASK: "inclusive-date-filter",
          SMEVALS_TASK_FIXTURE: "inclusive-date-filter",
        },
        runner: async () => {
          throw new Error("unexpected grader runner boom");
        },
        repoRoot: REPO_ROOT,
      });
      expect(caughtRunnerErr).toEqual({
        exitCode: 2,
        payload: {
          metrics: { complete: false, scope_valid: false, timed_out: false },
          tags: ["grader_failed"],
        },
      });

      // 10. CONTAINER_TREE_INSPECT_SCRIPT and inspectLocalDirectoryTree handle EACCES (0000 file)
      // cleanly without throwing, reporting a mode/unreadable scope_violation.
      const unreadableCtr = join(tempRoot, "ctr-unreadable");
      const unreadableRun = join(tempRoot, "run-unreadable");
      const unreadableFile = join(unreadableCtr, "src", "filter.js");
      await mkdir(unreadableRun, { mode: 0o700 });
      await _stageMutableTree("inclusive-date-filter", unreadableCtr);
      await chmod(unreadableFile, 0o000);
      try {
        const inspectOut = execFileSync(
          process.execPath,
          ["-e", CONTAINER_TREE_INSPECT_SCRIPT, unreadableCtr, "src/filter.js"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        const parsedInspect = JSON.parse(inspectOut) as {
          entries: Array<{ path: string; mode: number; sha256?: string }>;
          allowedFileBase64: string | null;
        };
        const filterEntry = parsedInspect.entries.find((entry) => {
          return entry.path === "src/filter.js";
        });
        expect(filterEntry?.mode).toBe(0o000);
        expect(filterEntry?.sha256).toBeUndefined();
        expect(parsedInspect.allowedFileBase64).toBeNull();

        await snapshotFixture({
          id: "inclusive-date-filter",
          containerId: "ctr-unreadable",
          runDir: unreadableRun,
          driver: _createDirSnapshotDriver(
            new Map([["ctr-unreadable", unreadableCtr]]),
          ),
          repoRoot: REPO_ROOT,
        });
        const unreadableGrade = await gradeFixture({
          id: "inclusive-date-filter",
          runDir: unreadableRun,
          runner: _createTestContainerRunner(),
          repoRoot: REPO_ROOT,
        });
        expect(unreadableGrade.complete).toBe(true);
        expect(unreadableGrade.outcome).toBe("fail");
        expect(unreadableGrade.reasonCodes).toContain("scope_violation");
      } finally {
        await chmod(unreadableFile, 0o644).catch(() => {});
      }

      // 11. Guard lstatSync/lstat against EACCES on a 0444 (readable,
      // non-searchable) dir, reporting a clean scope_violation.
      const unsearchableCtr = join(tempRoot, "ctr-unsearchable-dir");
      const unsearchableRun = join(tempRoot, "run-unsearchable-dir");
      const unsearchableSrc = join(unsearchableCtr, "src");
      await mkdir(unsearchableRun, { mode: 0o700 });
      await _stageMutableTree("inclusive-date-filter", unsearchableCtr);
      await chmod(unsearchableSrc, 0o444);
      try {
        const inspectOut = execFileSync(
          process.execPath,
          [
            "-e",
            CONTAINER_TREE_INSPECT_SCRIPT,
            unsearchableCtr,
            "src/filter.js",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        const parsedInspect = JSON.parse(inspectOut) as {
          entries: Array<{
            path: string;
            type: string;
            mode: number;
            nlink: number;
          }>;
          allowedFileBase64: string | null;
        };
        expect(
          parsedInspect.entries.find((entry) => {
            return entry.path === "src/filter.js";
          }),
        ).toEqual({
          path: "src/filter.js",
          type: "other",
          mode: 0,
          nlink: 0,
        });
        expect(parsedInspect.allowedFileBase64).toBeNull();

        await snapshotFixture({
          id: "inclusive-date-filter",
          containerId: "ctr-unsearchable-dir",
          runDir: unsearchableRun,
          driver: _createDirSnapshotDriver(
            new Map([["ctr-unsearchable-dir", unsearchableCtr]]),
          ),
          repoRoot: REPO_ROOT,
        });
        const unsearchableGrade = await gradeFixture({
          id: "inclusive-date-filter",
          runDir: unsearchableRun,
          runner: _createTestContainerRunner(),
          repoRoot: REPO_ROOT,
        });
        expect(unsearchableGrade.complete).toBe(true);
        expect(unsearchableGrade.outcome).toBe("fail");
        expect(unsearchableGrade.reasonCodes).toContain("scope_violation");
      } finally {
        await chmod(unsearchableSrc, 0o755).catch(() => {});
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
