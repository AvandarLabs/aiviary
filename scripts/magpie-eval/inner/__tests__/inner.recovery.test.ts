import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { loadFixture } from "../../fixtures/fixtures.ts";
import {
  buildSmevalsGradeArgv,
  buildSmevalsReportArgv,
  extractSmevalsReportCounts,
  recoverMissingInnerGrade,
  runNativeSmevalsReport,
} from "../inner.ts";
import type { NativeProcessInvocation, NativeProcessResult } from "../inner.ts";
import {
  createSmevalsRunDir,
  firstInnerSlot,
  REPO_ROOT,
  writeNativeRecords,
} from "./testHelpers.ts";

describe("inner grade recovery and native smevals report", () => {
  it("recovers missing grades without regrade, never overwrites grades, and extracts report counts", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-inner-recover-")),
    );
    const slot = firstInnerSlot();
    const fixture = await loadFixture(slot.task, REPO_ROOT);
    const evalDir = join(REPO_ROOT, "evals", "magpie", "inner");
    try {
      const runsDir = join(tempRoot, "runs");
      const runDir = await createSmevalsRunDir(runsDir, slot);
      await writeNativeRecords({
        runDir,
        slot,
        prompt: fixture.prompt,
        runnerExitCode: 0,
        outputText: "completed\n",
      });
      await mkdir(join(runDir, ".magpie-snapshot"), { mode: 0o700 });
      await writeFile(
        join(runDir, ".magpie-snapshot", "snapshot.json"),
        JSON.stringify({ schemaVersion: 1 }),
        { mode: 0o600 },
      );

      const seenInvocations: NativeProcessInvocation[] = [];
      const recovered = await recoverMissingInnerGrade({
        evalDir,
        runsDir,
        runDir,
        dockerHost: "unix:///tmp/colima-recover.sock",
        toolPath: "/custom/recover:/usr/bin",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        runProcess: async (invocation): Promise<NativeProcessResult> => {
          seenInvocations.push(invocation);
          expect(invocation.argv).toEqual(
            buildSmevalsGradeArgv({ evalDir, runsDir }),
          );
          expect(invocation.argv).not.toContain("--regrade");
          expect(invocation.env.DOCKER_HOST).toBe(
            "unix:///tmp/colima-recover.sock",
          );
          expect(invocation.env.PATH).toBe("/custom/recover:/usr/bin");
          expect(invocation.env.UV_PYTHON_INSTALL_DIR).toBe(
            "/Users/example/.local/share/uv/python",
          );
          const gradeDir = join(runDir, "grades", "default");
          await mkdir(gradeDir, { recursive: true, mode: 0o700 });
          await writeFile(
            join(gradeDir, "grade.yaml"),
            stringifyYaml({ outcome: "pass", score: 1.0, checks: [] }),
            { mode: 0o600 },
          );
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      });
      expect(recovered).toBe(true);
      expect(seenInvocations).toHaveLength(1);

      const secondTry = await recoverMissingInnerGrade({
        evalDir,
        runsDir,
        runDir,
        runProcess: async () => {
          throw new Error("must not regrade existing grade");
        },
      });
      expect(secondTry).toBe(false);

      const sampleReport = [
        "# magpie-m2-inner",
        "",
        "- Grader: default (version abc1234)",
        "- Graded: 16 runs (7 failed, 0 ungraded)",
        "- Generated: 2026-12-19T00:00:00Z",
        "- ⚠ 1 of 16 grades came from an older version of grader 'default'",
      ].join("\n");
      expect(extractSmevalsReportCounts(sampleReport)).toEqual({
        graded: 16,
        failed: 7,
        ungraded: 0,
        stale: 1,
      });

      const counts = await runNativeSmevalsReport({
        evalDir,
        runsDir,
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
        runProcess: async (invocation) => {
          expect(invocation.argv).toEqual(
            buildSmevalsReportArgv({ evalDir, runsDir }),
          );
          expect(invocation.env.UV_PYTHON_INSTALL_DIR).toBe(
            "/Users/example/.local/share/uv/python",
          );
          return { exitCode: 0, stdout: sampleReport, stderr: "" };
        },
      });
      await expect(
        runNativeSmevalsReport({
          evalDir,
          runsDir,
          uvPythonInstallDir: "relative/uv/python",
          runProcess: async () => {
            throw new Error("must not run report with invalid uv python dir");
          },
        }),
      ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
      expect(counts).toEqual({
        graded: 16,
        failed: 7,
        ungraded: 0,
        stale: 1,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
