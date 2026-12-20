import { execFileSync } from "node:child_process";
import {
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
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../baseline/baseline.ts";
import {
  buildOuterControlPrepCommands,
  buildOuterControlVerifierExecArgs,
  loadStageManifest,
  STAGE_MANIFEST_RESOLVED_SCHEMA,
  stageInputs,
} from "../stage.ts";
import {
  CHECKED_IN_STAGE_MANIFEST,
  createSyntheticStage,
  PREPARE_SH,
  REPLAY_PY,
  REPO_ROOT,
  runStageWithFixture,
} from "./stageTestHelpers.ts";

describe("stage manifest and prepare.sh invariants", () => {
  it("checked-in stage.v1.json is resolved and unresolved or symlink manifests fail closed", async () => {
    const checkedIn = await loadStageManifest(CHECKED_IN_STAGE_MANIFEST);
    expect(checkedIn.status).toBe("resolved");
    const parsedResolved = STAGE_MANIFEST_RESOLVED_SCHEMA.safeParse(checkedIn);
    expect(
      parsedResolved.success,
      parsedResolved.success ? "" : JSON.stringify(parsedResolved.error.issues),
    ).toBe(true);

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-stage-unresolved-")),
    );
    try {
      const linkedManifest = join(tempRoot, "linked-stage.v1.json");
      await symlink(CHECKED_IN_STAGE_MANIFEST, linkedManifest);
      await expect(loadStageManifest(linkedManifest)).rejects.toThrow(
        /symlink/i,
      );

      const unresolvedManifest = join(tempRoot, "unresolved-stage.v1.json");
      await writeFile(
        unresolvedManifest,
        JSON.stringify({ schemaVersion: 1, status: "unresolved" }, null, 2),
        { mode: 0o600 },
      );
      const inputsDir = join(tempRoot, "inputs");
      await mkdir(inputsDir, { mode: 0o700 });
      await expect(
        stageInputs({
          inputs: inputsDir,
          out: join(tempRoot, "out"),
          manifestPath: unresolvedManifest,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow(/unresolved/i);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("prepare.sh passes syntax and static pin invariants", async () => {
    const prepStat = await lstat(PREPARE_SH);
    expect(prepStat.isFile()).toBe(true);
    expect((prepStat.mode & 0o111) !== 0).toBe(true);
    execFileSync("bash", ["-n", PREPARE_SH], { stdio: "pipe" });
    const prepText = await readFile(PREPARE_SH, "utf8");
    const requiredTokens = [
      "is-inside-work-tree",
      "docker save",
      "dpkg-scanpackages",
      'NODE_VERSION="26.15.0"',
      "node-v${NODE_VERSION}-linux",
      "workspace.tar.gz",
      "--download-only",
      "uv python install",
      "uv-smevals",
      "uv-harbor",
      "environments-v*",
      "uv cache prune",
      "pnpm@${PNPM_VERSION}",
      '"platformDigest": raw["Id"]',
      "chmod -R a+rX",
      'chmod 0755 "$INPUTS/runtime"',
      'MAGPIE_UPSTREAM_TB_REV="$rev"',
    ];
    requiredTokens.forEach((token) => {
      expect(prepText).toContain(token);
    });
    const forbiddenTokens = [
      "corepack",
      "/run/m2/verifier-replay/verifier/",
      'UV_CACHE_ROOT="$(uv cache dir)"',
      "mkdir -p -m",
      "evals/magpie/inner/hidden",
      "evals/magpie/inner/reference",
    ];
    forbiddenTokens.forEach((token) => {
      expect(prepText).not.toContain(token);
    });
    const stageTemplateJson = JSON.parse(
      await readFile(CHECKED_IN_STAGE_MANIFEST, "utf8"),
    ) as { reproductionCommands?: { prepare?: string } };
    expect(stageTemplateJson.reproductionCommands?.prepare).toContain(
      'MAGPIE_UPSTREAM_TB_REV="$rev"',
    );
  });

  it("prepare.sh fails fast when MAGPIE_UPSTREAM_TB_REV is unset or --inputs is inside repo", async () => {
    const unsetRevTemp = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-prepare-unset-rev-")),
    );
    try {
      const unsetRevInputs = join(unsetRevTemp, "inputs-must-not-exist");
      let unsetRevExit = 0;
      let unsetRevStderr = "";
      try {
        execFileSync(PREPARE_SH, ["--inputs", unsetRevInputs], {
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error: unknown) {
        const failed = error as { status?: number; stderr?: Buffer | string };
        unsetRevExit = failed.status ?? -1;
        unsetRevStderr = String(failed.stderr ?? "");
      }
      expect(unsetRevExit).toBe(2);
      expect(unsetRevStderr).toContain("MAGPIE_UPSTREAM_TB_REV");
      await expect(lstat(unsetRevInputs)).rejects.toThrow();
    } finally {
      await rm(unsetRevTemp, { recursive: true, force: true });
    }

    const nonexistentInsideRepo = join(
      REPO_ROOT,
      `.magpie-prepare-must-not-exist-${Date.now()}`,
    );
    let insideRepoExit = 0;
    try {
      execFileSync(PREPARE_SH, ["--inputs", nonexistentInsideRepo], {
        env: { ...process.env, MAGPIE_UPSTREAM_TB_REV: "1".repeat(40) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error: unknown) {
      insideRepoExit = (error as { status?: number }).status ?? -1;
    }
    expect(insideRepoExit).toBe(2);
    await expect(lstat(nonexistentInsideRepo)).rejects.toThrow();
  });

  it("exports Harbor tasks to parent tasks dir and uses bash with per-distro apt replay", async () => {
    const prepText = await readFile(PREPARE_SH, "utf8");
    expect(prepText).toContain('--export -o "$INPUTS/tasks"');
    expect(prepText).not.toContain('--export -o "$target"');
    expect(prepText).toContain("apt-noble");
    expect(prepText).toContain("apt-trixie");
    expect(prepText).toContain('mktemp -d "$INPUTS/.tmp-prepare-');
    expect(prepText).toContain("libatomic.so.1");
    expect(prepText).toContain("patchelf --set-rpath");
    expect(prepText).toContain("/tmp/build-ws");

    const prepCommands = buildOuterControlPrepCommands({
      containerName: "ctr-l1-bash",
      repoRoot: REPO_ROOT,
      inputsDir: "/tmp/staged-inputs",
      request: {
        taskId: "constraints-scheduling",
        taskDir: "/tmp/staged-inputs/tasks/constraints-scheduling",
        imageId: `sha256:${"1".repeat(64)}`,
        mode: "positive",
      },
    });
    const solveCommand = prepCommands.find(([command, argv]) => {
      return command === "docker" && argv.includes("/solution/solve.sh");
    });
    expect(solveCommand?.[1]).toContain("bash");
    expect(solveCommand?.[1]).not.toContain("sh");
    expect(buildOuterControlVerifierExecArgs("ctr-l1-bash").slice(-2)).toEqual([
      "bash",
      "/tests/test.sh",
    ]);

    const replaySetup = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import importlib.util; s = importlib.util.spec_from_file_location("replay", ${JSON.stringify(REPLAY_PY)}); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.build_replay_setup_script("/run/m2/verifier-replay"))`,
      ],
      { encoding: "utf8" },
    );
    expect(replaySetup).toContain("/etc/os-release");
    expect(replaySetup).toContain("apt-${CODENAME}");
    expect(replaySetup).toContain(
      'rm -f "/run/m2/verifier-replay/python/python-3.13.tar.gz"',
    );
  });

  it("verifies optional aptReposByCodename and nodeSharedLibs and rejects tampering", async () => {
    const fixture = await createSyntheticStage("magpie-stage-apt-codename-");
    try {
      const nobleDir = join(fixture.inputsDir, "verifier", "apt-noble");
      await mkdir(nobleDir, { mode: 0o700 });
      const nobleCurl = Buffer.from("noble-curl-deb");
      const noblePkg = Buffer.from("Package: curl\n");
      const libAtomic = Buffer.from("fake-libatomic");
      await Promise.all([
        writeFile(join(nobleDir, "curl_8.5.0.deb"), nobleCurl, { mode: 0o644 }),
        writeFile(join(nobleDir, "Packages"), noblePkg, { mode: 0o644 }),
        writeFile(
          join(fixture.inputsDir, "runtime", "bin", "libatomic.so.1"),
          libAtomic,
          { mode: 0o644 },
        ),
      ]);
      const withCodename = {
        ...fixture.manifest,
        runtime: {
          ...fixture.manifest.runtime,
          nodeSharedLibs: [
            {
              file: "runtime/bin/libatomic.so.1",
              sha256: sha256Hex(libAtomic),
            },
          ],
        },
        verifierDeps: {
          ...fixture.manifest.verifierDeps,
          aptReposByCodename: {
            noble: {
              aptCurl: {
                file: "verifier/apt-noble/curl_8.5.0.deb",
                sha256: sha256Hex(nobleCurl),
              },
              aptPackagesIndex: {
                file: "verifier/apt-noble/Packages",
                sha256: sha256Hex(noblePkg),
              },
            },
          },
        },
      };
      await writeFile(
        fixture.manifestPath,
        JSON.stringify(withCodename, null, 2),
        { mode: 0o600 },
      );
      const campaign = await runStageWithFixture(fixture, {
        out: join(fixture.root, "out-codename-ok"),
      });
      expect(campaign.gates.L1).toBe("passed");

      const libPath = join(
        fixture.inputsDir,
        "runtime",
        "bin",
        "libatomic.so.1",
      );
      await writeFile(libPath, "tampered-lib", { mode: 0o644 });
      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-lib-bad"),
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
      await writeFile(libPath, libAtomic, { mode: 0o644 });

      await writeFile(join(nobleDir, "Packages"), "tampered", { mode: 0o644 });
      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-codename-bad"),
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);
});
