import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../baseline/baseline.ts";
import {
  createSyntheticStage,
  REPLAY_PY,
  runStageWithFixture,
  VERIFY_TASK_PY,
} from "./stageTestHelpers.ts";

/** Runs `python3 -B replay.py ...` and returns its exit status (0 on pass). */
function _execReplayStatus(args: readonly string[]): number {
  try {
    execFileSync("python3", ["-B", REPLAY_PY, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return 0;
  } catch (error: unknown) {
    return (error as { status?: number }).status ?? -1;
  }
}

describe("stage replay shim and task verification", () => {
  it("replay.py curl-shim serves pinned bytes and rejects uncached or tampered URLs", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-replay-shim-")),
    );
    try {
      const cachedFile = join(tempRoot, "install.sh");
      const content = "#!/bin/sh\necho uv 0.9.5\n";
      await writeFile(cachedFile, content, { mode: 0o644 });
      const manifestPath = join(tempRoot, "replay.json");
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          urls: {
            "https://astral.sh/uv/0.9.5/install.sh": {
              path: cachedFile,
              sha256: sha256Hex(content),
            },
          },
        }),
        { mode: 0o600 },
      );

      const fetched = execFileSync(
        "python3",
        [
          "-B",
          REPLAY_PY,
          "curl-shim",
          "--manifest",
          manifestPath,
          "--",
          "--proto",
          "=https",
          "--tlsv1.2",
          "--retry",
          "3",
          "-LsSf",
          "https://astral.sh/uv/0.9.5/install.sh",
        ],
        { encoding: "utf8" },
      );
      expect(fetched).toBe(content);

      const uncachedStatus = _execReplayStatus([
        "curl-shim",
        "--manifest",
        manifestPath,
        "--",
        "-LsSf",
        "https://evil.example/unpinned.sh",
      ]);
      expect(uncachedStatus).not.toBe(0);

      await writeFile(cachedFile, "#!/bin/sh\necho tampered\n", {
        mode: 0o644,
      });
      const tamperedStatus = _execReplayStatus([
        "curl-shim",
        "--manifest",
        manifestPath,
        "--",
        "-LsSf",
        "https://astral.sh/uv/0.9.5/install.sh",
      ]);
      expect(tamperedStatus).not.toBe(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("replay.py stage-bundle refuses before stop_confirmed and succeeds with UV_OFFLINE=1", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-replay-bundle-")),
    );
    try {
      const sourceBundle = join(tempRoot, "bundle-src");
      await mkdir(join(sourceBundle, "wheels"), { recursive: true });
      await mkdir(join(sourceBundle, "python"), { recursive: true });
      const unconfirmedStatus = _execReplayStatus([
        "stage-bundle",
        "--source",
        sourceBundle,
        "--dest",
        join(tempRoot, "bundle-denied"),
      ]);
      expect(unconfirmedStatus).not.toBe(0);

      const stagedEnvJson = execFileSync(
        "python3",
        [
          "-B",
          REPLAY_PY,
          "stage-bundle",
          "--stop-confirmed",
          "--source",
          sourceBundle,
          "--dest",
          join(tempRoot, "bundle-ok"),
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(stagedEnvJson)).toMatchObject({
        UV_OFFLINE: "1",
        UV_NO_INDEX: "1",
        UV_NO_CONFIG: "1",
        UV_PYTHON_DOWNLOADS: "never",
        UV_FIND_LINKS: join(tempRoot, "bundle-ok", "wheels"),
        UV_CACHE_DIR: join(tempRoot, "bundle-ok", "uv-cache"),
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("verify_task.py uses Packager.compute_content_hash with single sha256 prefix", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-verify-task-")),
    );
    try {
      const taskDir = join(tempRoot, "sample-task");
      await mkdir(join(taskDir, "environment"), { recursive: true });
      await mkdir(join(taskDir, "tests"), { recursive: true });
      await writeFile(join(taskDir, "instruction.md"), "Do task.\n");
      await writeFile(
        join(taskDir, "environment", "Dockerfile"),
        "FROM scratch\n",
      );
      await writeFile(join(taskDir, "tests", "test.sh"), "#!/bin/sh\nexit 0\n");
      const out = execFileSync(
        "uv",
        [
          "run",
          "--offline",
          "--no-project",
          "--with",
          "harbor==0.30.0",
          "python",
          "-B",
          VERIFY_TASK_PY,
          "--task-dir",
          taskDir,
          "--json",
        ],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(out) as {
        harborDigest: string;
        instructionSha256: string;
        testShSha256: string;
      };
      expect(parsed.harborDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(parsed.harborDigest.startsWith("sha256:sha256:")).toBe(false);
      expect(parsed.instructionSha256).toBe(sha256Hex("Do task.\n"));
      expect(parsed.testShSha256).toBe(sha256Hex("#!/bin/sh\nexit 0\n"));
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects missing, symlinked, tampered, and extra-URL verifier replay-manifest.json", async () => {
    const fixture = await createSyntheticStage("magpie-stage-replay-manifest-");
    try {
      const replayPath = join(
        fixture.inputsDir,
        "verifier",
        "replay-manifest.json",
      );
      const validReplayRaw = await readFile(replayPath, "utf8");
      const validReplayObj = JSON.parse(validReplayRaw) as {
        schemaVersion: number;
        urls: Record<string, { path: string; sha256: string }>;
      };
      const rejectWith = async (label: string) => {
        await expect(
          runStageWithFixture(fixture, {
            out: join(fixture.root, `out-replay-${label}`),
          }),
        ).rejects.toThrow();
      };

      await unlink(replayPath);
      await rejectWith("missing");

      const outsideReplay = join(fixture.root, "outside-replay-manifest.json");
      await writeFile(outsideReplay, validReplayRaw, { mode: 0o644 });
      await symlink(outsideReplay, replayPath);
      await rejectWith("symlink");
      await unlink(replayPath);

      const tamperedSha = structuredClone(validReplayObj);
      const installer =
        tamperedSha.urls[fixture.manifest.verifierDeps.uvInstaller.url];
      if (installer !== undefined) {
        installer.sha256 = "f".repeat(64);
      }
      await writeFile(replayPath, JSON.stringify(tamperedSha), { mode: 0o644 });
      await rejectWith("tampered-sha");

      const tamperedPath = structuredClone(validReplayObj);
      const dist =
        tamperedPath.urls[fixture.manifest.verifierDeps.uvDistribution.url];
      if (dist !== undefined) {
        dist.path = "/run/m2/verifier-replay/uv-installer/wrong.tar.gz";
      }
      await writeFile(replayPath, JSON.stringify(tamperedPath), {
        mode: 0o644,
      });
      await rejectWith("tampered-path");

      const extraUrl = structuredClone(validReplayObj);
      extraUrl.urls["https://evil.example/extra.sh"] = {
        path: "/run/m2/verifier-replay/uv-installer/install.sh",
        sha256: fixture.manifest.verifierDeps.uvInstaller.sha256,
      };
      await writeFile(replayPath, JSON.stringify(extraUrl), { mode: 0o644 });
      await rejectWith("extra-url");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});
