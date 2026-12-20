import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSchedule } from "../../schedule/schedule.ts";
import { getUvPythonInstallDirFromEnv } from "../../supervisor/docker.ts";
import {
  buildForcedTimeoutOuterOptions,
  buildOfflineStageUvEnv,
  buildOuterControlPrepCommands,
  buildOuterControlVerifierExecArgs,
  extractVerifiedWorkspaceArchive,
  parseDockerImageInspectJson,
  parseOllamaApiVersionJson,
  parseOllamaVersionOutput,
} from "../stage.ts";
import {
  createSyntheticStage,
  REPO_ROOT,
  runStageWithFixture,
} from "./stageTestHelpers.ts";

describe("stage parsers, outer control commands, and env forwarding", () => {
  it("ollama version and docker inspect parsers handle valid and malformed payloads", () => {
    expect(
      parseOllamaVersionOutput(
        "ollama version is 0.40.21\nWarning: client version is 0.40.23\n",
      ),
    ).toEqual({ server: "0.40.21", client: "0.40.23" });
    expect(parseOllamaVersionOutput("ollama version is 0.40.21\n")).toEqual({
      server: "0.40.21",
      client: "0.40.21",
    });
    expect(() => {
      return parseOllamaVersionOutput("not an ollama version");
    }).toThrow();
    expect(() => {
      return parseDockerImageInspectJson("null");
    }).toThrow();
    expect(() => {
      return parseDockerImageInspectJson("{corrupt");
    }).toThrow();
    expect(() => {
      return parseOllamaApiVersionJson(null);
    }).toThrow();
    expect(() => {
      return parseOllamaApiVersionJson({ version: "not-semver" });
    }).toThrow();
    expect(parseOllamaApiVersionJson({ version: "0.40.21" })).toBe("0.40.21");
  });

  it("normalizes platformDigest to image Id when RepoDigests differs or is empty", () => {
    const configId = `sha256:${"1".repeat(64)}`;
    const manifestDigest = `sha256:${"e".repeat(64)}`;
    const layerDigest = `sha256:${"a".repeat(64)}`;
    const expected = {
      imageId: configId,
      digest: configId,
      platform: "linux/arm64",
      layers: [layerDigest],
    };
    expect(
      parseDockerImageInspectJson(
        JSON.stringify({
          Id: configId,
          RepoDigests: [`debian@${manifestDigest}`],
          Os: "linux",
          Architecture: "arm64",
          RootFS: { Layers: [layerDigest] },
        }),
      ),
    ).toEqual(expected);
    expect(
      parseDockerImageInspectJson(
        JSON.stringify({
          Id: configId,
          RepoDigests: [],
          Os: "linux",
          Architecture: "arm64",
          RootFS: { Layers: [layerDigest] },
        }),
      ),
    ).toEqual(expected);
  });

  it("outer control container prep enforces UID-10001 solve order and sterile verifier env", () => {
    const prepCommands = buildOuterControlPrepCommands({
      containerName: "ctr-l1-pos",
      repoRoot: REPO_ROOT,
      inputsDir: "/tmp/staged-inputs",
      request: {
        taskId: "constraints-scheduling",
        taskDir: "/tmp/staged-inputs/tasks/constraints-scheduling",
        imageId: `sha256:${"1".repeat(64)}`,
        mode: "positive",
      },
    });
    const runCommand = prepCommands[0];
    expect(runCommand?.[0]).toBe("docker");
    expect(runCommand?.[1]).toEqual(
      expect.arrayContaining([
        "--network",
        "none",
        "--workdir",
        "/app",
        "no-new-privileges:true",
      ]),
    );
    expect(
      runCommand?.[1].some((arg) => {
        return arg.startsWith("/run/m2/home:") && arg.includes("uid=10001");
      }),
    ).toBe(true);

    const findStep = (match: (command: string, argv: string[]) => boolean) => {
      return prepCommands.findIndex(([command, argv]) => {
        return match(command, argv);
      });
    };
    const indices = [
      findStep((command, argv) => {
        return (
          command === "docker" &&
          argv.join(" ").includes("chown 10001:10001") &&
          !argv.join(" ").includes("-R")
        );
      }),
      findStep((command, argv) => {
        return (
          command === "docker" && argv.join(" ").includes(".magpie-preflight-")
        );
      }),
      findStep((command, argv) => {
        return (
          command === "docker" &&
          argv.includes("mkdir") &&
          argv.includes("/solution")
        );
      }),
      findStep((command, argv) => {
        return (
          command === "docker" &&
          argv[0] === "cp" &&
          argv.some((arg) => {
            return arg.endsWith(":/solution/");
          })
        );
      }),
      findStep((command, argv) => {
        return command === "docker" && argv.includes("/solution/solve.sh");
      }),
      findStep((command, argv) => {
        return (
          command === "docker" &&
          argv.includes("rm") &&
          argv.includes("/solution")
        );
      }),
      findStep((command, argv) => {
        return command === "python3" && argv.includes("install-container");
      }),
      findStep((command, argv) => {
        return (
          command === "docker" &&
          argv.includes("mkdir") &&
          argv.includes("/tests") &&
          argv.includes("/logs/verifier")
        );
      }),
      findStep((command, argv) => {
        return (
          command === "docker" &&
          argv[0] === "cp" &&
          argv.some((arg) => {
            return arg.endsWith(":/tests/");
          })
        );
      }),
    ];
    indices.forEach((value, position) => {
      expect(value).toBeGreaterThan(
        position === 0 ? 0 : indices[position - 1]!,
      );
    });

    const solveArgv = prepCommands[indices[4]!]?.[1] ?? [];
    expect(solveArgv.slice(0, 6)).toEqual([
      "exec",
      "-u",
      "10001:10001",
      "-w",
      "/app",
      "ctr-l1-pos",
    ]);
    expect(solveArgv).toEqual(expect.arrayContaining(["/usr/bin/env", "-i"]));
    expect(solveArgv.slice(-2)).toEqual(["bash", "/solution/solve.sh"]);

    const execArgs = buildOuterControlVerifierExecArgs("ctr-l1-pos");
    expect(execArgs).toEqual(
      expect.arrayContaining([
        "UV_OFFLINE=1",
        "UV_NO_INDEX=1",
        "UV_PYTHON_DOWNLOADS=never",
        "UV_NO_CONFIG=1",
      ]),
    );
  });

  it("buildOfflineStageUvEnv stays sterile and excludes /opt/m2/bin", () => {
    const stageUvEnv = buildOfflineStageUvEnv({
      emptyHome: "/tmp/empty-stage-home",
      uvCacheDir: "/tmp/staged-harbor-uv-cache",
      uvPythonInstallDir: "/Users/example/.local/share/uv/python",
    });
    expect(stageUvEnv).toMatchObject({
      HOME: "/tmp/empty-stage-home",
      UV_OFFLINE: "1",
      UV_NO_CONFIG: "1",
      UV_PYTHON_DOWNLOADS: "never",
      UV_CACHE_DIR: "/tmp/staged-harbor-uv-cache",
      UV_PYTHON_INSTALL_DIR: "/Users/example/.local/share/uv/python",
    });
    expect(stageUvEnv.OPENAI_API_KEY).toBeUndefined();
    const pathDirs = (stageUvEnv.PATH ?? "").split(":");
    expect(pathDirs).toContain(dirname(process.execPath));
    expect(pathDirs).toContain("/opt/homebrew/bin");
    expect(pathDirs).not.toContain("/opt/m2/bin");
  });

  it("enforces 0o755 on extracted workspace root and wires forced-timeout RunOuterOptions", async () => {
    const fixture = await createSyntheticStage("magpie-stage-extract-");
    try {
      const sourceWorkspace = join(fixture.root, "restrictive-ws");
      await mkdir(sourceWorkspace, { mode: 0o700 });
      await chmod(sourceWorkspace, 0o700);
      await writeFile(join(sourceWorkspace, "marker.txt"), "ok\n", {
        mode: 0o644,
      });
      const archivePath = join(fixture.root, "restrictive-ws.tar.gz");
      execFileSync("tar", ["-czf", archivePath, "-C", sourceWorkspace, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        stdio: "pipe",
      });
      const extractWorkRoot = join(fixture.root, "extract-work");
      await mkdir(extractWorkRoot, { mode: 0o700 });
      const destDir = await extractVerifiedWorkspaceArchive({
        workRoot: extractWorkRoot,
        archivePath,
      });
      expect((await lstat(destDir)).mode & 0o777).toBe(0o755);

      const firstOuterSlot = buildSchedule("a".repeat(64), {
        root: REPO_ROOT,
      }).find((item) => {
        return item.tier === "outer";
      });
      if (firstOuterSlot === undefined) {
        throw new Error("Expected at least one outer slot.");
      }
      const outerOptions = buildForcedTimeoutOuterOptions({
        slot: firstOuterSlot,
        inputsDir: fixture.inputsDir,
        jobsDir: join(fixture.root, "jobs-opt"),
        repoRoot: REPO_ROOT,
        uvCacheDir: join(fixture.root, "uv-opt"),
        stagedRuntime: destDir,
        manifest: fixture.manifest,
        probe: { beforeBytes: 0, lateWrites: -1 },
        toolPath: "/custom/tools:/usr/bin",
        dockerHost: "unix:///tmp/colima-stage.sock",
        dockerComposePluginPath: "/opt/docker/cli-plugins/docker-compose",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
      });
      expect(outerOptions.toolPath).toBe("/custom/tools:/usr/bin");
      expect(outerOptions.dockerHost).toBe("unix:///tmp/colima-stage.sock");
      expect(outerOptions.dockerComposePluginPath).toBe(
        "/opt/docker/cli-plugins/docker-compose",
      );
      expect(outerOptions.uvPythonInstallDir).toBe(
        "/Users/example/.local/share/uv/python",
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("forwards UV_PYTHON_INSTALL_DIR and dockerComposePluginPath into offline Harbor env", async () => {
    const fixture = await createSyntheticStage("magpie-stage-uv-wire-");
    try {
      const fakeBinDir = join(fixture.root, "fake-uv-bin");
      await mkdir(fakeBinDir, { mode: 0o700 });
      const uvProbeOut = join(fixture.root, "uv-env-observed.txt");
      const fakeUvPath = join(fakeBinDir, "uv");
      await writeFile(
        fakeUvPath,
        [
          "#!/bin/sh",
          `printf 'HOME=%s\\nUV_PYTHON_INSTALL_DIR=%s\\nUV_OFFLINE=%s\\nDOCKER_CONFIG=%s\\n' "$HOME" "$UV_PYTHON_INSTALL_DIR" "$UV_OFFLINE" "$DOCKER_CONFIG" > "${uvProbeOut}"`,
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(fakeUvPath, 0o755);

      let forcedTimeoutContext: Record<string, string | undefined> | undefined;
      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-stage-uv-wire"),
          uvCacheDir: join(fixture.root, "uv-opt"),
          toolPath: `${fakeBinDir}:/usr/bin:/bin`,
          dockerHost: "unix:///tmp/colima-stage.sock",
          dockerComposePluginPath: "/opt/docker/cli-plugins/docker-compose",
          uvPythonInstallDir: "/Users/example/.local/share/uv/python",
          prepareStagedCache: undefined,
          suiteControls: {
            runInnerControls: fixture.suiteControls.runInnerControls,
            runIsolationAndEnvControls:
              fixture.suiteControls.runIsolationAndEnvControls,
            runForcedTimeoutControl: async (context) => {
              forcedTimeoutContext = context;
              return { ok: false, reason: "staging_failed" };
            },
          },
        }),
      ).rejects.toThrow(/forced-timeout/);
      const probeText = await readFile(uvProbeOut, "utf8");
      expect(probeText).toContain(
        "UV_PYTHON_INSTALL_DIR=/Users/example/.local/share/uv/python\n",
      );
      expect(probeText).toContain("UV_OFFLINE=1\n");
      expect(probeText).toContain("DOCKER_CONFIG=\n");
      expect(forcedTimeoutContext).toEqual({
        toolPath: `${fakeBinDir}:/usr/bin:/bin`,
        dockerHost: "unix:///tmp/colima-stage.sock",
        dockerComposePluginPath: "/opt/docker/cli-plugins/docker-compose",
        uvPythonInstallDir: "/Users/example/.local/share/uv/python",
      });

      const expectedAutoPythonDir =
        (await getUvPythonInstallDirFromEnv()) ?? "";
      await expect(
        runStageWithFixture(fixture, {
          out: join(fixture.root, "out-stage-uv-auto"),
          uvCacheDir: join(fixture.root, "uv-opt"),
          toolPath: `${fakeBinDir}:/usr/bin:/bin`,
          prepareStagedCache: undefined,
          suiteControls: {
            runInnerControls: fixture.suiteControls.runInnerControls,
            runIsolationAndEnvControls:
              fixture.suiteControls.runIsolationAndEnvControls,
            runForcedTimeoutControl: async () => {
              return {
                ok: false,
                reason: "staging_failed",
              };
            },
          },
        }),
      ).rejects.toThrow(/forced-timeout/);
      expect(await readFile(uvProbeOut, "utf8")).toContain(
        `UV_PYTHON_INSTALL_DIR=${expectedAutoPythonDir}\n`,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);
});
