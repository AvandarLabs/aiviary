import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePinnedPi } from "../pinnedPi/pinnedPi.ts";
import {
  assertConfigDirAbsentInTree,
  chooseAbsentConfigDir,
  createPrivateLaunch,
  readPrivateConfigDir,
  verifyPrivateLaunchBeforeSpawn,
} from "./privateLaunch.ts";

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

type TreeSnapshot = Record<string, string>;

async function _snapshotTree(root: string): Promise<TreeSnapshot> {
  const snapshot: TreeSnapshot = {};
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => {
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });
    await entries.reduce(async (previous, entry) => {
      await previous;
      const fullPath = join(dir, entry.name);
      const rel = relative(root, fullPath).split(sep).join("/");
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink()) {
        snapshot[rel] = `symlink:${await readlink(fullPath)}`;
      } else if (stats.isDirectory()) {
        snapshot[rel] = "dir";
        await walk(fullPath);
      } else if (stats.isFile()) {
        const bytes = await readFile(fullPath);
        snapshot[rel] = `file:${bytes.toString("base64")}`;
      }
    }, Promise.resolve());
  };
  await walk(root);
  return snapshot;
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

async function _startFakeOpenAiServer(): Promise<{
  baseUrl: string;
  capturedSystemPrompts: string[];
  close: () => Promise<void>;
}> {
  const capturedSystemPrompts: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        const systemMessage = body.messages?.find((message) => {
          return message.role === "system" || message.role === "developer";
        });
        const content = systemMessage?.content;
        capturedSystemPrompts.push(
          typeof content === "string" ? content : JSON.stringify(content ?? ""),
        );
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunkPayload = JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "test-model",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "OK" },
              finish_reason: null,
            },
          ],
        });
        const donePayload = JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "test-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        });
        res.write(`data: ${chunkPayload}\n\n`);
        res.write(`data: ${donePayload}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    capturedSystemPrompts,
    close: async () => {
      await new Promise<void>((resolvePromise, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolvePromise();
          }
        });
      });
    },
  };
}

async function _writeFakeModels(
  agentDir: string,
  baseUrl: string,
): Promise<void> {
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          ollama: {
            baseUrl,
            api: "openai-completions",
            apiKey: "ollama",
            models: [
              {
                id: "test-model",
                name: "test-model",
                input: ["text"],
                contextWindow: 131072,
                maxTokens: 1024,
              },
            ],
          },
        },
      },
      undefined,
      2,
    ),
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ enableAnalytics: false }),
  );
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

async function _runRpcPrompt(options: {
  execPath: string;
  cliPath: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      options.execPath,
      [
        options.cliPath,
        "--offline",
        "--no-approve",
        "--no-skills",
        "--no-extensions",
        "--no-mcp",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--no-session",
        "--mode",
        "rpc",
        "--model",
        "ollama/test-model",
        "--models",
        "ollama/test-model",
      ],
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let sentPrompt = false;
    let buffer = "";
    const finish = () => {
      child.stdin.end();
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach((line) => {
        if (line.trim() === "") {
          return;
        }
        try {
          const event = JSON.parse(line) as { type?: string; command?: string };
          if (
            event.type === "response" &&
            event.command === "get_state" &&
            !sentPrompt
          ) {
            sentPrompt = true;
            child.stdin.write(
              `${JSON.stringify({ id: "2", type: "prompt", message: "Reply with OK." })}\n`,
            );
          } else if (event.type === "agent_end") {
            finish();
          }
        } catch {
          // Ignore non-JSON lines if any.
        }
      });
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.write(`${JSON.stringify({ id: "1", type: "get_state" })}\n`);
  });
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("createPrivateLaunch", () => {
  it("shields commands before startup settings", async () => {
    const pi = await resolvePinnedPi();
    const execPath = await realpath(process.execPath);
    const home = await _makeTempDir("private-launch-home-");
    const cwd = await _makeTempDir("private-launch-cwd-");
    const cleanCwd = await _makeTempDir("private-launch-clean-cwd-");
    const stockHome = await _makeTempDir("private-launch-stock-home-");
    const stockAgentDir = join(stockHome, "agent");
    await mkdir(stockAgentDir, { mode: 0o700 });

    await mkdir(join(cwd, ".pi", "commands"), { recursive: true });
    await writeFile(join(cwd, ".pi", "settings.json"), "{ invalid json");
    await writeFile(join(cwd, ".pi", "commands", "x.md"), "legacy command\n");
    const danglingName = `.pi-isolated-${"a".repeat(32)}`;
    await symlink("/nonexistent/dangling-target", join(cwd, danglingName));

    const before = await _snapshotTree(cwd);
    const beforeEntries = (await readdir(cwd)).sort();

    const launch = await createPrivateLaunch({ home, cwd, pi });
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
    const help = helpResult.stdout;
    expect(helpResult.code).toBe(0);
    expect(help).toContain(configDir);

    const server = await _startFakeOpenAiServer();
    const cleanHome = await _makeTempDir("private-launch-clean-home-");
    const cleanLaunch = await createPrivateLaunch({
      home: cleanHome,
      cwd: cleanCwd,
      pi,
    });
    try {
      await _writeFakeModels(launch.agentDir, server.baseUrl);
      await _writeFakeModels(cleanLaunch.agentDir, server.baseUrl);
      await _writeFakeModels(stockAgentDir, server.baseUrl);

      const hostileRpc = await _runRpcPrompt({
        execPath,
        cliPath: pi.cliPath,
        cwd,
        env: isolatedEnv,
      });
      expect(hostileRpc.code).toBe(0);

      const after = await _snapshotTree(cwd);
      const afterEntries = (await readdir(cwd)).sort();
      const createdProjectEntries = afterEntries.filter((entry) => {
        return !beforeEntries.includes(entry);
      });
      expect(after).toEqual(before);
      expect(createdProjectEntries).toEqual([]);

      const stockRpc = await _runRpcPrompt({
        execPath,
        cliPath: pi.cliPath,
        cwd: cleanCwd,
        env: _buildMinimalEnv({ homeDir: stockHome, agentDir: stockAgentDir }),
      });
      expect(stockRpc.code).toBe(0);

      const cleanIsolatedRpc = await _runRpcPrompt({
        execPath,
        cliPath: pi.cliPath,
        cwd: cleanCwd,
        env: _buildMinimalEnv({
          homeDir: cleanLaunch.root,
          agentDir: cleanLaunch.agentDir,
          packageDir: cleanLaunch.packageDir,
        }),
      });
      expect(cleanIsolatedRpc.code).toBe(0);

      const [hostilePrompt, stockPrompt, cleanIsolatedPrompt] =
        server.capturedSystemPrompts;
      expect(hostilePrompt).toBeDefined();
      expect(stockPrompt).toBeDefined();
      expect(cleanIsolatedPrompt).toBeDefined();
      expect(hostilePrompt).not.toContain(configDir);
      expect(cleanIsolatedPrompt).not.toContain(
        await readPrivateConfigDir(cleanLaunch.packageDir),
      );
      expect(
        cleanIsolatedPrompt?.replaceAll(cleanLaunch.packageDir, pi.root),
      ).toBe(stockPrompt);
      expect(
        hostilePrompt
          ?.replaceAll(cwd, cleanCwd)
          .replaceAll(launch.packageDir, pi.root),
      ).toBe(stockPrompt);
    } finally {
      await server.close();
      await cleanLaunch.dispose();
      await launch.dispose();
    }

    await expect(lstat(launch.root)).rejects.toThrow();
    expect((await lstat(home)).isDirectory()).toBe(true);
    expect((await lstat(pi.cliPath)).isFile()).toBe(true);
  }, 30_000);

  it("allocates a random sibling on collision and isolates disposal", async () => {
    const pi = await resolvePinnedPi();
    const home = await _makeTempDir("private-launch-concurrent-");
    const cwd = await _makeTempDir("private-launch-concurrent-cwd-");

    const first = await createPrivateLaunch({ home, cwd, pi });
    const second = await createPrivateLaunch({ home, cwd, pi });
    try {
      expect(first.root).toBe(join(home, "launch"));
      expect(second.root).not.toBe(first.root);
      expect(dirname(second.root)).toBe(home);
      await first.dispose();
      await expect(lstat(first.root)).rejects.toThrow();
      expect((await lstat(second.root)).isDirectory()).toBe(true);
    } finally {
      await second.dispose();
    }
  });

  it("rejects escaping parents, symlink homes, unsafe links, and dangling collisions", async () => {
    const pi = await resolvePinnedPi();
    const base = await _makeTempDir("private-launch-unsafe-");
    const realHome = join(base, "real-home");
    const aliasHome = join(base, "alias-home");
    const cwd = join(base, "parent", "child");
    await mkdir(realHome, { mode: 0o700 });
    await mkdir(cwd, { recursive: true });
    await symlink(realHome, aliasHome);

    await expect(
      createPrivateLaunch({ home: aliasHome, cwd, pi }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      createPrivateLaunch({ home: join(aliasHome, "nested"), cwd, pi }),
    ).rejects.toThrow(/symlink/i);
    await expect(
      createPrivateLaunch({ home: `${realHome}/../escape`, cwd, pi }),
    ).rejects.toThrow(/escape|relative|\.\./i);

    const danglingLaunchHome = join(base, "dangling-launch-home");
    await mkdir(danglingLaunchHome, { mode: 0o700 });
    await symlink("/nonexistent/launch", join(danglingLaunchHome, "launch"));
    await expect(
      createPrivateLaunch({ home: danglingLaunchHome, cwd, pi }),
    ).rejects.toThrow(/symlink/i);

    const colliding = `.pi-isolated-${"b".repeat(32)}`;
    const fallback = `.pi-isolated-${"c".repeat(32)}`;
    await symlink("/nonexistent/ancestor", join(base, "parent", colliding));
    await expect(
      assertConfigDirAbsentInTree({ cwd, configDir: colliding }),
    ).rejects.toThrow(/exists|collision/i);

    const candidates = [colliding, fallback];
    let index = 0;
    const chosen = await chooseAbsentConfigDir(cwd, () => {
      const value = candidates[index];
      index += 1;
      return value ?? fallback;
    });
    expect(chosen).toBe(fallback);

    const launch = await createPrivateLaunch({ home: realHome, cwd, pi });
    try {
      const configDir = await readPrivateConfigDir(launch.packageDir);
      const aliasRoot = join(base, "alias-pkg-parent");
      await symlink(launch.root, aliasRoot);
      await expect(
        readPrivateConfigDir(join(aliasRoot, "package")),
      ).rejects.toThrow(/symlink/i);

      const linkedManifestDir = join(base, "linked-manifest-pkg");
      await mkdir(linkedManifestDir, { mode: 0o700 });
      await symlink(
        join(launch.packageDir, "package.json"),
        join(linkedManifestDir, "package.json"),
      );
      await expect(readPrivateConfigDir(linkedManifestDir)).rejects.toThrow(
        /symlink/i,
      );

      await symlink("/nonexistent/raced", join(cwd, configDir));
      await expect(
        verifyPrivateLaunchBeforeSpawn({ launch, cwd, pi }),
      ).rejects.toThrow(/exists|collision/i);
    } finally {
      await launch.dispose();
    }

    const missingHomeOnBadCwd = join(base, "missing-home-bad-cwd");
    await expect(
      createPrivateLaunch({
        home: missingHomeOnBadCwd,
        cwd: join(base, "no-such-cwd"),
        pi,
      }),
    ).rejects.toThrow();
    await expect(lstat(missingHomeOnBadCwd)).rejects.toThrow();

    const missingHomeOnBadPi = join(base, "missing-home-bad-pi");
    await expect(
      createPrivateLaunch({
        home: missingHomeOnBadPi,
        cwd,
        pi: {
          root: join(base, "no-such-pi"),
          cliPath: join(base, "no-such-pi", "dist", "bundle", "cli.js"),
          version: "1.8.0",
        },
      }),
    ).rejects.toThrow();
    await expect(lstat(missingHomeOnBadPi)).rejects.toThrow();

    // Non-collision ENOENT on a path whose name contains "collision" must not retry.
    let generatorCalls = 0;
    const missingCollisionPath = join(base, "my-collision-missing");
    await expect(
      chooseAbsentConfigDir(missingCollisionPath, () => {
        generatorCalls += 1;
        return fallback;
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(generatorCalls).toBe(1);
  });

  it("shares in-flight dispose, supports retry after failure, and stays idempotent", async () => {
    const pi = await resolvePinnedPi();
    const base = await _makeTempDir("private-launch-dispose-");
    const home = join(base, "home");
    const cwd = join(base, "cwd");
    await mkdir(home, { mode: 0o700 });
    await mkdir(cwd);

    const first = await createPrivateLaunch({ home, cwd, pi });
    if (process.getuid?.() !== 0) {
      await chmod(first.root, 0o500);
      try {
        await expect(first.dispose()).rejects.toThrow();
      } finally {
        await chmod(first.root, 0o700);
      }
      expect((await lstat(first.root)).isDirectory()).toBe(true);
    }

    const firstCall = first.dispose();
    const secondCall = first.dispose();
    expect(secondCall).toBe(firstCall);
    await Promise.all([firstCall, secondCall]);
    await expect(lstat(first.root)).rejects.toThrow();

    const replacement = await createPrivateLaunch({ home, cwd, pi });
    try {
      expect(replacement.root).toBe(first.root);
      await first.dispose();
      expect((await lstat(replacement.root)).isDirectory()).toBe(true);
    } finally {
      await replacement.dispose();
    }
  });
});
