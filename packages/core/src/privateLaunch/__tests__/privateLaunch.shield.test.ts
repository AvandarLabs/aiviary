import { spawn } from "node:child_process";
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
import { dirname, isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePinnedPi } from "../../pinnedPi/pinnedPi.ts";
import {
  createPrivateLaunch,
  readPrivateConfigDir,
  verifyPrivateLaunchBeforeSpawn,
} from "../privateLaunch.ts";

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

function _buildMinimalEnv(options: {
  homeDir: string;
  agentDir: string;
  packageDir?: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: options.homeDir,
    USERPROFILE: options.homeDir,
    XDG_CONFIG_HOME: join(options.homeDir, "xdg-config"),
    XDG_CACHE_HOME: join(options.homeDir, "xdg-cache"),
    XDG_DATA_HOME: join(options.homeDir, "xdg-data"),
    XDG_STATE_HOME: join(options.homeDir, "xdg-state"),
    TMPDIR: options.homeDir,
    PI_CODING_AGENT_DIR: options.agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  };
  if (options.packageDir !== undefined) {
    env["PI_PACKAGE_DIR"] = options.packageDir;
  }
  return env;
}

async function _runCommand(options: {
  execPath: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  stdinText?: string;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(options.execPath, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText);
    }
    child.stdin.end();
  });
}

async function _seedHostileCwd(cwd: string): Promise<string> {
  await mkdir(join(cwd, ".pi", "commands"), { recursive: true });
  await writeFile(join(cwd, ".pi", "settings.json"), "{ invalid json");
  await writeFile(join(cwd, ".pi", "commands", "x.md"), "legacy command\n");
  const danglingName = `.pi-isolated-${"a".repeat(32)}`;
  await symlink("/nonexistent/dangling-target", join(cwd, danglingName));
  return danglingName;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("createPrivateLaunch shield", () => {
  it("builds a verified private package view and cleans up on dispose", async () => {
    const pi = await resolvePinnedPi();
    const home = await _makeTempDir("private-launch-home-");
    const cwd = await _makeTempDir("private-launch-cwd-");
    const danglingName = await _seedHostileCwd(cwd);

    const launch = await createPrivateLaunch({ home, cwd, pi });
    try {
      expect(isAbsolute(launch.root)).toBe(true);
      expect(launch.root).toBe(join(home, "launch"));
      expect(launch.agentDir).toBe(join(home, "launch", "agent"));
      expect(launch.packageDir).toBe(join(home, "launch", "package"));
      expect((await lstat(launch.root)).mode & 0o777).toBe(0o700);

      const configDir = await readPrivateConfigDir(launch.packageDir);
      expect(configDir).not.toBe(".pi");
      expect(configDir).not.toBe(danglingName);
      await verifyPrivateLaunchBeforeSpawn({ launch, cwd, pi });

      const originalPkg = JSON.parse(
        await readFile(join(pi.root, "package.json"), "utf8"),
      ) as Record<string, unknown>;
      const viewPkg = JSON.parse(
        await readFile(join(launch.packageDir, "package.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(viewPkg).toEqual({
        ...originalPkg,
        piConfig: {
          ...(originalPkg["piConfig"] as Record<string, unknown>),
          configDir,
        },
      });
    } finally {
      await launch.dispose();
    }

    await expect(lstat(launch.root)).rejects.toThrow();
    expect((await lstat(home)).isDirectory()).toBe(true);
    expect((await lstat(pi.cliPath)).isFile()).toBe(true);
  });

  it("shields --help output with the private config dir", async () => {
    const pi = await resolvePinnedPi();
    const execPath = await realpath(process.execPath);
    const home = await _makeTempDir("private-launch-home-");
    const cwd = await _makeTempDir("private-launch-cwd-");
    await _seedHostileCwd(cwd);

    const launch = await createPrivateLaunch({ home, cwd, pi });
    try {
      const configDir = await readPrivateConfigDir(launch.packageDir);
      const isolatedEnv = _buildMinimalEnv({
        homeDir: launch.root,
        agentDir: launch.agentDir,
        packageDir: launch.packageDir,
      });

      const helpResult = await _runCommand({
        execPath,
        args: [
          pi.cliPath,
          "--offline",
          "--no-approve",
          "--no-skills",
          "--no-extensions",
          "--no-mcp",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "--help",
        ],
        cwd,
        env: isolatedEnv,
      });
      expect(helpResult.code).toBe(0);
      expect(helpResult.stdout).toContain(configDir);
    } finally {
      await launch.dispose();
    }
  }, 30_000);
});
