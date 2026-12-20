import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildDefaultHostToolPath,
  buildWorkerAppProvisionArgs,
  buildWorkerAppWritePreflightArgv,
  createDockerMountTempDir,
  linkDockerComposePlugin,
  parseDockerComposePluginPathJson,
  getDockerComposePluginPathFromEnv,
  getDockerHostFromEnv,
  getDockerMountTempRootFromEnv,
  getUvPythonInstallDirFromEnv,
  WORKER_UID_GID,
} from "../docker.ts";

describe("host Docker environment, plugin linking, mount temp dirs, and /app preflight", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(await mkdtemp(join(tmpdir(), "magpie-sup-env-")));
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("builds controlled host tool PATH and resolves DOCKER_HOST by precedence", async () => {
    const pathDirs = buildDefaultHostToolPath().split(":");
    expect(pathDirs).toContain(dirname(process.execPath));
    expect(pathDirs).toContain("/opt/homebrew/bin");
    expect(pathDirs).toContain("/usr/local/bin");
    expect(pathDirs).toContain("/usr/bin");
    expect(pathDirs).toContain("/bin");
    expect(pathDirs).not.toContain("/opt/m2/bin");

    expect(
      await getDockerHostFromEnv({
        explicit: "unix:///tmp/explicit.sock",
        env: { DOCKER_HOST: "unix:///tmp/env.sock" },
        inspectContextHost: async () => {
          return "unix:///tmp/ctx.sock";
        },
      }),
    ).toBe("unix:///tmp/explicit.sock");
    expect(
      await getDockerHostFromEnv({
        env: { DOCKER_HOST: "unix:///tmp/env.sock" },
        inspectContextHost: async () => {
          return "unix:///tmp/ctx.sock";
        },
      }),
    ).toBe("unix:///tmp/env.sock");
    expect(
      await getDockerHostFromEnv({
        env: {},
        inspectContextHost: async () => {
          return "unix:///Users/example/.colima/default/docker.sock";
        },
      }),
    ).toBe("unix:///Users/example/.colima/default/docker.sock");
    expect(
      await getDockerHostFromEnv({
        env: {},
        inspectContextHost: async () => {
          return undefined;
        },
      }),
    ).toBeUndefined();
    await expect(
      getDockerHostFromEnv({ explicit: "not-a-valid-docker-host" }),
    ).rejects.toThrow(/DOCKER_HOST/);
  });

  it("resolves and canonicalizes docker-compose plugin paths from JSON and explicit overrides", async () => {
    const pluginRoot = await realpath(
      await mkdtemp(join(tempRoot, "docker-plugin-")),
    );
    const fakeRealBin = join(pluginRoot, "real-docker-compose");
    await writeFile(fakeRealBin, "#!/bin/sh\necho compose\n", { mode: 0o755 });
    await chmod(fakeRealBin, 0o755);
    const fakePluginLink = join(pluginRoot, "docker-compose-link");
    await symlink(fakeRealBin, fakePluginLink);

    expect(
      parseDockerComposePluginPathJson(
        JSON.stringify([
          { Name: "buildx", Path: "/tmp/docker-buildx" },
          { Name: "compose", Path: fakePluginLink },
        ]),
      ),
    ).toBe(fakePluginLink);
    expect(
      parseDockerComposePluginPathJson(
        JSON.stringify([{ Name: "buildx", Path: "/tmp/docker-buildx" }]),
      ),
    ).toBeUndefined();
    expect(parseDockerComposePluginPathJson("null")).toBeUndefined();
    expect(parseDockerComposePluginPathJson("{corrupt")).toBeUndefined();

    expect(
      await getDockerComposePluginPathFromEnv({
        explicit: fakePluginLink,
        inspectPluginsJson: async () => {
          return JSON.stringify([{ Name: "compose", Path: "/should/not/use" }]);
        },
      }),
    ).toBe(fakeRealBin);
    expect(
      await getDockerComposePluginPathFromEnv({
        inspectPluginsJson: async () => {
          return JSON.stringify([
            { Name: "buildx", Path: "/tmp/docker-buildx" },
            { Name: "compose", Path: fakePluginLink },
          ]);
        },
      }),
    ).toBe(fakeRealBin);
    expect(
      await getDockerComposePluginPathFromEnv({
        inspectPluginsJson: async () => {
          return JSON.stringify([
            { Name: "compose", Path: join(pluginRoot, "missing-compose") },
          ]);
        },
      }),
    ).toBeUndefined();
    expect(
      await getDockerComposePluginPathFromEnv({
        inspectPluginsJson: async () => {
          return undefined;
        },
      }),
    ).toBeUndefined();
    await expect(
      getDockerComposePluginPathFromEnv({
        explicit: join(pluginRoot, "does-not-exist"),
      }),
    ).rejects.toThrow(/dockerComposePluginPath/);
    await expect(
      getDockerComposePluginPathFromEnv({ explicit: pluginRoot }),
    ).rejects.toThrow(/dockerComposePluginPath/);
    await expect(
      getDockerComposePluginPathFromEnv({
        explicit: "relative/docker-compose",
      }),
    ).rejects.toThrow(/dockerComposePluginPath/);
  });

  it("links only docker-compose into isolated HOME and resolves UV_PYTHON_INSTALL_DIR", async () => {
    const pluginRoot = await realpath(
      await mkdtemp(join(tempRoot, "docker-link-")),
    );
    const fakeRealBin = join(pluginRoot, "real-docker-compose");
    await writeFile(fakeRealBin, "#!/bin/sh\necho compose\n", { mode: 0o755 });
    await chmod(fakeRealBin, 0o755);
    const fakePluginLink = join(pluginRoot, "docker-compose-link");
    await symlink(fakeRealBin, fakePluginLink);

    const emptyHome = await realpath(
      await mkdtemp(join(tempRoot, "isolated-home-")),
    );
    const createdLink = await linkDockerComposePlugin(
      emptyHome,
      fakePluginLink,
    );
    expect(createdLink).toBe(
      join(emptyHome, ".docker", "cli-plugins", "docker-compose"),
    );
    expect((await lstat(join(emptyHome, ".docker"))).mode & 0o777).toBe(0o700);
    expect(
      (await lstat(join(emptyHome, ".docker", "cli-plugins"))).mode & 0o777,
    ).toBe(0o700);
    expect((await lstat(createdLink)).isSymbolicLink()).toBe(true);
    expect(await readlink(createdLink)).toBe(fakeRealBin);
    expect(await readdir(join(emptyHome, ".docker"))).toEqual(["cli-plugins"]);
    expect(await readdir(join(emptyHome, ".docker", "cli-plugins"))).toEqual([
      "docker-compose",
    ]);
    await expect(
      lstat(join(emptyHome, ".docker", "config.json")),
    ).rejects.toThrow();

    const linkedHome = join(pluginRoot, "linked-home");
    await symlink(emptyHome, linkedHome);
    await expect(
      linkDockerComposePlugin(linkedHome, fakeRealBin),
    ).rejects.toThrow(/emptyHome/);

    expect(
      await getUvPythonInstallDirFromEnv({
        explicit: "/opt/explicit/uv/python",
        env: { UV_PYTHON_INSTALL_DIR: "/opt/env/uv/python" },
        inspectUvPythonDir: async () => {
          return "/opt/cmd/uv/python";
        },
      }),
    ).toBe("/opt/explicit/uv/python");
    expect(
      await getUvPythonInstallDirFromEnv({
        env: { UV_PYTHON_INSTALL_DIR: "/opt/env/uv/python" },
        inspectUvPythonDir: async () => {
          return "/opt/cmd/uv/python";
        },
      }),
    ).toBe("/opt/env/uv/python");
    expect(
      await getUvPythonInstallDirFromEnv({
        env: {},
        inspectUvPythonDir: async () => {
          return "  /Users/example/.local/share/uv/python\n";
        },
      }),
    ).toBe("/Users/example/.local/share/uv/python");
    expect(
      await getUvPythonInstallDirFromEnv({
        env: {},
        inspectUvPythonDir: async () => {
          return undefined;
        },
      }),
    ).toBeUndefined();
    await expect(
      getUvPythonInstallDirFromEnv({ explicit: "relative/uv/python" }),
    ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    await expect(
      getUvPythonInstallDirFromEnv({ explicit: "/tmp/../etc/uv" }),
    ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
    await expect(
      getUvPythonInstallDirFromEnv({
        env: { UV_PYTHON_INSTALL_DIR: "relative/env/python" },
      }),
    ).rejects.toThrow(/UV_PYTHON_INSTALL_DIR/);
  });

  it("places Docker bind-mount temp dirs under ~/.cache on darwin and tmpdir on linux, rejecting symlinks", async () => {
    expect(
      getDockerMountTempRootFromEnv({
        platform: "darwin",
        home: "/Users/example",
        osTmpDir: "/var/folders/xx/yy/T",
      }),
    ).toBe("/Users/example/.cache/avandar-magpie-docker-tmp");
    expect(
      getDockerMountTempRootFromEnv({
        platform: "linux",
        home: "/home/example",
        osTmpDir: "/tmp",
      }),
    ).toBe("/tmp");
    if (process.platform === "darwin") {
      const savedHome = process.env["HOME"];
      process.env["HOME"] = "/tmp/sterile-empty-home";
      try {
        const resolved = getDockerMountTempRootFromEnv();
        expect(resolved.startsWith("/tmp/sterile-empty-home")).toBe(false);
        expect(resolved).toMatch(
          /^\/Users\/[^/]+\/\.cache\/avandar-magpie-docker-tmp$/,
        );
      } finally {
        if (savedHome === undefined) {
          delete process.env["HOME"];
        } else {
          process.env["HOME"] = savedHome;
        }
      }
    }
    const fakeBase = join(tempRoot, "docker-mount-base");
    const created = await createDockerMountTempDir("magpie-test-", {
      baseDir: fakeBase,
    });
    try {
      expect((await lstat(fakeBase)).mode & 0o777).toBe(0o700);
      const dirStat = await lstat(created);
      expect(dirStat.isDirectory()).toBe(true);
      expect(dirStat.isSymbolicLink()).toBe(false);
      expect(dirStat.mode & 0o777).toBe(0o755);
      expect(created).toBe(await realpath(created));
    } finally {
      await rm(created, { recursive: true, force: true });
    }
    const linkedBase = join(tempRoot, "docker-mount-linked-base");
    await symlink(fakeBase, linkedBase);
    await expect(
      createDockerMountTempDir("magpie-test-", { baseDir: linkedBase }),
    ).rejects.toThrow(/symlink|directory/i);
  });

  it("builds non-recursive /app provisioning and disposable UID-10001 write-and-remove preflight commands", () => {
    const provisionArgs = buildWorkerAppProvisionArgs();
    const provisionJoined = provisionArgs.join(" ");
    expect(provisionJoined).toContain("chown 10001:10001");
    expect(provisionJoined).toContain("chmod 0755");
    expect(provisionJoined).toContain('test -d "$1"');
    expect(provisionJoined).toContain('test ! -L "$1"');
    expect(provisionJoined).not.toContain("-R");
    expect(provisionArgs.at(-1)).toBe("/app");

    const preflightArgv = buildWorkerAppWritePreflightArgv(
      "ctr-preflight-1",
      ".magpie-preflight-0123456789abcdef",
    );
    expect(preflightArgv.slice(0, 7)).toEqual([
      "exec",
      "-u",
      WORKER_UID_GID,
      "-w",
      "/app",
      "ctr-preflight-1",
      "/usr/bin/env",
    ]);
    expect(preflightArgv).toContain("-i");
    expect(preflightArgv.join(" ")).toContain("set -C");
    expect(preflightArgv.join(" ")).toContain('rm -f "/app/$probe"');
    expect(preflightArgv.at(-1)).toBe(".magpie-preflight-0123456789abcdef");

    expect(() => {
      buildWorkerAppWritePreflightArgv("ctr-preflight-1", "../escape");
    }).toThrow(/probe/i);
    expect(() => {
      buildWorkerAppWritePreflightArgv("bad;ctr", ".magpie-preflight-abc");
    }).toThrow(/container/i);
  });
});
