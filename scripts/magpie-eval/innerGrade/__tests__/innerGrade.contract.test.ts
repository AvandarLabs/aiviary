import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { INNER_FIXTURE_IDS, loadFixture } from "../../fixtures/fixtures.ts";
import {
  appendBoundedStreamChunk,
  buildGradingContainerArgv,
  MAX_GRADING_STREAM_BYTES,
  parseNodeTapOutput,
  runInnerChecker,
  snapshotFixture,
} from "../innerGrade.ts";
import {
  CHECKER_PATH,
  createDirSnapshotDriver,
  createTestContainerRunner,
  GRADER_YAML_PATH,
  REPO_ROOT,
  stageMutableTree,
} from "./testHelpers.ts";

describe("innerGrade checker contract and Docker argv", () => {
  it("validates default.yaml, check.mjs, Docker isolation argv, and TAP parser", async () => {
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
  });

  it("passes all four fixtures on reference and keeps grade workspace empty", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-all-")),
    );
    try {
      for (const id of INNER_FIXTURE_IDS) {
        const fixture = await loadFixture(id, REPO_ROOT);
        const refBytes = await readFile(fixture.referencePath);
        const containerDir = join(tempRoot, `ctr-${id}`);
        const runDir = join(tempRoot, `run-${id}`);
        const gradeWorkspace = join(tempRoot, `grade-ws-${id}`);
        await mkdir(runDir, { mode: 0o700 });
        await mkdir(gradeWorkspace, { mode: 0o700 });
        await stageMutableTree(id, containerDir);
        await writeFile(
          join(containerDir, ...fixture.allowedPath.split("/")),
          refBytes,
          { mode: 0o644 },
        );
        await chmod(
          join(containerDir, ...fixture.allowedPath.split("/")),
          0o644,
        );
        await snapshotFixture({
          id,
          containerId: `ctr-${id}`,
          runDir,
          driver: createDirSnapshotDriver(
            new Map([[`ctr-${id}`, containerDir]]),
          ),
          repoRoot: REPO_ROOT,
        });
        const checked = await runInnerChecker({
          argv: [],
          env: {
            SMEVALS_RUN_DIR: runDir,
            SMEVALS_TASK: id,
            SMEVALS_TASK_FIXTURE: id,
          },
          runner: createTestContainerRunner(),
          repoRoot: REPO_ROOT,
        });
        expect(checked.exitCode).toBe(0);
        expect(checked.payload.score).toBe(1);
        expect(checked.payload.metrics.complete).toBe(true);
        expect(checked.payload.metrics.scope_valid).toBe(true);
        expect(checked.payload.tags).toEqual(["ok"]);
        expect(await readdir(gradeWorkspace)).toEqual([]);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("executes check.mjs directly and caps bounded stream capture", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-cli-")),
    );
    try {
      const argError = await runInnerChecker({
        argv: ["--unexpected"],
        env: { SMEVALS_RUN_DIR: tempRoot, SMEVALS_TASK: "stable-dedupe" },
        runner: createTestContainerRunner(),
        repoRoot: REPO_ROOT,
      });
      expect(argError.exitCode).toBe(2);
      expect(argError.payload.score).toBeUndefined();

      const cliRun = join(tempRoot, "run-cli-check");
      const cliContainer = join(tempRoot, "ctr-cli-check");
      const cliGradeWorkspace = join(tempRoot, "grade-cli-ws");
      await mkdir(cliRun, { mode: 0o700 });
      await mkdir(cliGradeWorkspace, { mode: 0o700 });
      await stageMutableTree("inclusive-date-filter", cliContainer);
      await writeFile(join(cliContainer, "extra.js"), "export {};\n", {
        mode: 0o644,
      });
      await snapshotFixture({
        id: "inclusive-date-filter",
        containerId: "ctr-cli-check",
        runDir: cliRun,
        driver: createDirSnapshotDriver(
          new Map([["ctr-cli-check", cliContainer]]),
        ),
        repoRoot: REPO_ROOT,
      });
      let cliExit = 0;
      let cliStdout = "";
      try {
        cliStdout = execFileSync(CHECKER_PATH, [], {
          cwd: cliGradeWorkspace,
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
        const execError = error as { status?: number; stdout?: string };
        cliExit = execError.status ?? -1;
        cliStdout = execError.stdout ?? "";
      }
      expect(cliExit).toBe(1);
      expect(JSON.parse(cliStdout)).toEqual({
        score: 0,
        metrics: { complete: true, scope_valid: false, timed_out: false },
        tags: ["scope_violation"],
      });
      expect(await readdir(cliGradeWorkspace)).toEqual([]);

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
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
