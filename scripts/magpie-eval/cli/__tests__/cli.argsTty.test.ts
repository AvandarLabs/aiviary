import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { saveEvidence } from "../../evidence/evidence.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import { formatL1RecoveryRecordLocation } from "../../stage/stage.ts";
import { getDockerMountTempRootFromEnv } from "../../supervisor/docker.ts";
import { buildEvalHelp, parseEvalArgs, parseEvalEnv, runEval } from "../cli.ts";
import {
  makeCampaign,
  makeResources,
  makeZeroWinAttempt,
} from "./cliTestFixtures.ts";
import {
  captureStreams,
  getPins,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";

const execFileAsync = promisify(execFile);

describe("magpie-eval CLI argument parsing, env validation, and TTY flows", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("prompts on TTY, exits nonzero on cancellation, and rejects noninteractive omissions", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-tty-")),
    );
    const out = join(sandbox, "campaign");
    try {
      const noCmd = captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noCmd,
        }),
      ).toBe(2);
      expect(noCmd.stdout.join("")).toBe("");
      expect(noCmd.stderr.join("")).toContain("pnpm magpie-eval");

      const noOut = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report"]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noOut,
        }),
      ).toBe(2);
      expect(noOut.stdout.join("")).toBe("");
      expect(noOut.stderr.join("")).toContain("Usage:");
      expect(noOut.stderr.join("")).toContain("--out");

      const noInputs = captureStreams();
      expect(
        await runEval(parseEvalArgs(["stage", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...noInputs,
        }),
      ).toBe(2);
      expect(noInputs.stdout.join("")).toBe("");
      expect(noInputs.stderr.join("")).toContain("Usage:");
      expect(noInputs.stderr.join("")).toContain("--inputs");

      const cancelled = captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: true,
          selectOption: async () => {
            return undefined;
          },
          ...cancelled,
        }),
      ).toBe(1);
      expect(cancelled.stdout.join("")).toBe("");
      expect(cancelled.stderr.join("")).toMatch(/cancel/i);

      const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
      await saveEvidence({
        out,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "passed",
          L4: "passed",
          L5: "pending",
        }),
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: makeResources(pins),
      });
      for (const slot of allSlots) {
        await saveEvidence({
          out,
          kind: "attempt",
          value: makeZeroWinAttempt({ runId: "run-cli2026a", slot, pins }),
        });
      }

      const interactiveOk = captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: true,
          verifyRepoBaseline: verifyCachedBaseline,
          selectOption: async () => {
            return 4;
          },
          askIfMissing: async () => {
            return out;
          },
          ...interactiveOk,
        }),
      ).toBe(0);
      expect(JSON.parse(interactiveOk.stdout.join("")).complete).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects unsafe paths, unknown flags, non-stage --inputs, and overrides", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-args-")),
    );
    const linkOut = join(sandbox, "symlink-out");
    await symlink(join(sandbox, "target"), linkOut);
    try {
      expect(() => {
        return parseEvalArgs(["run", "--unknown-flag"]);
      }).toThrow();
      expect(() => {
        return parseEvalArgs(["run", "--model", "gpt-4o", "--out", sandbox]);
      }).toThrow(/model|locked/i);
      expect(() => {
        return parseEvalArgs(["run", "--model=gpt-4o", "--out", sandbox]);
      }).toThrow(/model|locked/i);
      expect(() => {
        return parseEvalArgs(["run", "--inputs", sandbox, "--out", sandbox]);
      }).toThrow(/--inputs/);
      expect(() => {
        return parseEvalArgs(["bogus", "--out", sandbox]);
      }).toThrow(/unknown command/i);

      const insideRepo = captureStreams();
      expect(
        await runEval(
          parseEvalArgs([
            "report",
            "--out",
            join(REPO_ROOT, ".tmp-cli-denied"),
          ]),
          { repoRoot: REPO_ROOT, isInteractive: false, ...insideRepo },
        ),
      ).toBe(1);
      expect(insideRepo.stdout.join("")).toBe("");

      const symOut = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", linkOut]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...symOut,
        }),
      ).toBe(1);

      const overlapDir = join(sandbox, "overlap");
      await mkdir(overlapDir, { mode: 0o700 });
      const overlap = captureStreams();
      expect(
        await runEval(
          parseEvalArgs([
            "stage",
            "--inputs",
            overlapDir,
            "--out",
            join(overlapDir, "sub"),
          ]),
          { repoRoot: REPO_ROOT, isInteractive: false, ...overlap },
        ),
      ).toBe(1);
      expect(overlap.stderr.join("")).toMatch(/overlap/i);

      const helpRun = captureStreams();
      expect(
        await runEval(parseEvalArgs(["--help"]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          ...helpRun,
        }),
      ).toBe(0);
      expect(helpRun.stdout.join("")).toBe(buildEvalHelp());
      expect(helpRun.stderr.join("")).toBe("");

      const { stdout, stderr } = await execFileAsync(process.execPath, [
        join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
        "--help",
      ]);
      expect(stdout).toContain("pnpm magpie-eval");
      expect(stderr).toBe("");
      expect(
        (
          await lstat(join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"))
        ).isFile(),
      ).toBe(true);

      const parsedEnv = parseEvalEnv({
        DOCKER_HOST: "unix:///var/run/docker.sock",
        UV_PYTHON_INSTALL_DIR: "/opt/uv/python",
        MAGPIE_OLLAMA_UPSTREAM: "http://127.0.0.1:11434",
        NO_COLOR: "1",
        PATH: "/usr/bin:/bin",
      });
      expect(parsedEnv.dockerHost).toBe("unix:///var/run/docker.sock");
      expect(parsedEnv.uvPythonInstallDir).toBe("/opt/uv/python");
      expect(parsedEnv.ollamaUpstream.origin).toBe("http://127.0.0.1:11434");
      expect(parsedEnv.noColor).toBe(true);
      expect(() => {
        return parseEvalEnv({ MAGPIE_TASKS: "all" });
      }).toThrow(/disallowed/i);
      expect(() => {
        return parseEvalEnv({ MAGPIE_TIER: "inner" });
      }).toThrow(/disallowed/i);
      expect(() => {
        return parseEvalEnv({ MAGPIE_SKIP_GATES: "1" });
      }).toThrow(/disallowed/i);
      expect(() => {
        return parseEvalEnv({ DOCKER_HOST: "ftp://invalid" });
      }).toThrow();
      expect(() => {
        return parseEvalEnv({ UV_PYTHON_INSTALL_DIR: "../relative" });
      }).toThrow();
      expect(() => {
        return parseEvalEnv({
          MAGPIE_OLLAMA_UPSTREAM: "https://api.example.com",
        });
      }).toThrow();

      await expect(
        execFileAsync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
            "report",
            "--out",
            join(sandbox, "env-out"),
          ],
          { env: { ...process.env, MAGPIE_MODEL: "gpt-4o" } },
        ),
      ).rejects.toMatchObject({ code: 2 });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves retained Compose project and $DOCKER_TMP recovery path without leaking host paths", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-recpath-")),
    );
    const inputs = join(sandbox, "inputs");
    const out = join(sandbox, "campaign");
    await mkdir(inputs, { recursive: true, mode: 0o700 });
    try {
      const projectName = "magpie-l1-outer-constraints-deadbeef";
      const logicalRecord = formatL1RecoveryRecordLocation(
        join(
          getDockerMountTempRootFromEnv(),
          "magpie-l1-iso-cli-rec",
          "outer-constraints-scheduling",
        ),
      );
      expect(logicalRecord).toBe(
        "$DOCKER_TMP/magpie-l1-iso-cli-rec/outer-constraints-scheduling/cleanup-recovery.json",
      );

      const logicalStreams = captureStreams();
      const logicalExit = await runEval(
        parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          stageInputs: async () => {
            throw new Error(
              `L1 isolation, readability, env sterility, and denial controls failed (stop_unconfirmed; retained Compose project ${projectName}; recovery record: ${logicalRecord}).`,
            );
          },
          ...logicalStreams,
        },
      );
      expect(logicalExit).toBe(1);
      expect(logicalStreams.stdout.join("")).toBe("");
      const logicalStderr = logicalStreams.stderr.join("");
      expect(logicalStderr).toContain("stop_unconfirmed");
      expect(logicalStderr).toContain(projectName);
      expect(logicalStderr).toContain(logicalRecord);
      expect(logicalStderr).not.toContain("recovery record: <redacted-path>");
      expect(logicalStderr).not.toContain(sandbox);
      expect(logicalStderr).not.toMatch(/\/(?:Users|home)\//);

      const rawMacPath =
        "/Users/example/.cache/avandar-magpie-docker-tmp/magpie-l1-iso-raw/outer-constraints/cleanup-recovery.json";
      const rawStreams = captureStreams();
      const rawExit = await runEval(
        parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          stageInputs: async () => {
            throw new Error(
              `L1 controls failed (stop_unconfirmed; retained Compose project ${projectName}; recovery record: ${rawMacPath}; note: /Users/example/.ssh/id_rsa).`,
            );
          },
          ...rawStreams,
        },
      );
      expect(rawExit).toBe(1);
      const rawStderr = rawStreams.stderr.join("");
      expect(rawStderr).toContain(projectName);
      expect(rawStderr).toContain(
        "$DOCKER_TMP/magpie-l1-iso-raw/outer-constraints/cleanup-recovery.json",
      );
      expect(rawStderr).toContain("note: <redacted-path>");
      expect(rawStderr).not.toContain("/Users/example");
      expect(rawStderr).not.toContain(sandbox);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
