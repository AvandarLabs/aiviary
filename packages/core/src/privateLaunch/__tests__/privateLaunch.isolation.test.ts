import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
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
import { dirname, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePinnedPi } from "../../pinnedPi/pinnedPi.ts";
import { createPrivateLaunch, readPrivateConfigDir } from "../privateLaunch.ts";

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

async function _snapshotTree(root: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort(
      (left, right) => {
        return left.name < right.name ? -1 : 1;
      },
    );
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = relative(root, fullPath).split(sep).join("/");
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink()) {
        snapshot[rel] = `symlink:${await readlink(fullPath)}`;
      } else if (stats.isDirectory()) {
        snapshot[rel] = "dir";
        await walk(fullPath);
      } else if (stats.isFile()) {
        snapshot[rel] = `file:${(await readFile(fullPath)).toString("base64")}`;
      }
    }
  };
  await walk(root);
  return snapshot;
}

const FAKE_SSE_RESPONSE = [
  '{"id":"chatcmpl-test","object":"chat.completion.chunk","created":1700000000,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}',
  '{"id":"chatcmpl-test","object":"chat.completion.chunk","created":1700000000,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11}}',
  "[DONE]",
]
  .map((entry) => {
    return `data: ${entry}\n\n`;
  })
  .join("");

function _handleChatCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  capturedSystemPrompts: string[],
): void {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const content = body.messages?.find((message) => {
      return message.role === "system" || message.role === "developer";
    })?.content;
    capturedSystemPrompts.push(
      typeof content === "string" ? content : JSON.stringify(content ?? ""),
    );
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(FAKE_SSE_RESPONSE);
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
      _handleChatCompletion(req, res, capturedSystemPrompts);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    capturedSystemPrompts,
    close: () => {
      return new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) => {
          if (error) {
            rejectPromise(error);
          } else {
            resolvePromise();
          }
        });
      });
    },
  };
}

const RPC_PROBE_FLAGS = [
  "--offline --no-approve --no-skills --no-extensions --no-mcp",
  "--no-prompt-templates --no-themes --no-context-files --no-session",
  "--mode rpc --model ollama/test-model --models ollama/test-model",
]
  .join(" ")
  .split(" ");

async function _writeFakeModels(
  agentDir: string,
  baseUrl: string,
): Promise<void> {
  const modelsJson = JSON.stringify({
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
  });
  await Promise.all([
    writeFile(join(agentDir, "models.json"), modelsJson),
    writeFile(join(agentDir, "settings.json"), '{"enableAnalytics":false}'),
  ]);
}

function _buildMinimalEnv(options: {
  homeDir: string;
  agentDir: string;
  packageDir?: string;
}): Record<string, string> {
  return {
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
    ...(options.packageDir !== undefined
      ? { PI_PACKAGE_DIR: options.packageDir }
      : {}),
  };
}

function _handleRpcLine(
  line: string,
  child: ChildProcessWithoutNullStreams,
  state: { sentPrompt: boolean },
): void {
  if (line.trim() === "") return;
  try {
    const event = JSON.parse(line) as { type?: string; command?: string };
    if (
      event.type === "response" &&
      event.command === "get_state" &&
      !state.sentPrompt
    ) {
      state.sentPrompt = true;
      child.stdin.write(
        `${JSON.stringify({ id: "2", type: "prompt", message: "Reply with OK." })}\n`,
      );
    } else if (event.type === "agent_end") {
      child.stdin.end();
    }
  } catch {
    // Ignore non-JSON lines if any.
  }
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
      [options.cliPath, ...RPC_PROBE_FLAGS],
      { cwd: options.cwd, env: options.env, shell: false, stdio: "pipe" },
    );
    let stdout = "";
    let stderr = "";
    let buffer = "";
    const state = { sentPrompt: false };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach((line) => {
        _handleRpcLine(line, child, state);
      });
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.write('{"id":"1","type":"get_state"}\n');
  });
}

async function _assertPromptEquivalence(
  prompts: readonly string[],
  dirs: {
    launchPackageDir: string;
    cleanPackageDir: string;
    piRoot: string;
    cwd: string;
    cleanCwd: string;
  },
): Promise<void> {
  const [configDir, cleanConfigDir] = await Promise.all([
    readPrivateConfigDir(dirs.launchPackageDir),
    readPrivateConfigDir(dirs.cleanPackageDir),
  ]);
  const [hostilePrompt, stockPrompt, cleanIsolatedPrompt] = prompts;
  expect(hostilePrompt).toBeDefined();
  expect(stockPrompt).toBeDefined();
  expect(cleanIsolatedPrompt).toBeDefined();
  expect(hostilePrompt).not.toContain(configDir);
  expect(cleanIsolatedPrompt).not.toContain(cleanConfigDir);
  expect(
    cleanIsolatedPrompt?.replaceAll(dirs.cleanPackageDir, dirs.piRoot),
  ).toBe(stockPrompt);
  expect(
    hostilePrompt
      ?.replaceAll(dirs.cwd, dirs.cleanCwd)
      .replaceAll(dirs.launchPackageDir, dirs.piRoot),
  ).toBe(stockPrompt);
}

async function _runIsolationScenario(options: {
  cwd: string;
  cleanCwd: string;
  stockHome: string;
  stockAgentDir: string;
  launch: Awaited<ReturnType<typeof createPrivateLaunch>>;
  cleanLaunch: Awaited<ReturnType<typeof createPrivateLaunch>>;
  pi: Awaited<ReturnType<typeof resolvePinnedPi>>;
  baseUrl: string;
}): Promise<void> {
  const [execPath, before, beforeEntries] = await Promise.all([
    realpath(process.execPath),
    _snapshotTree(options.cwd),
    readdir(options.cwd),
    _writeFakeModels(options.launch.agentDir, options.baseUrl),
    _writeFakeModels(options.cleanLaunch.agentDir, options.baseUrl),
    _writeFakeModels(options.stockAgentDir, options.baseUrl),
  ]);
  const runs = [
    {
      cwd: options.cwd,
      homeDir: options.launch.root,
      agentDir: options.launch.agentDir,
      packageDir: options.launch.packageDir,
    },
    {
      cwd: options.cleanCwd,
      homeDir: options.stockHome,
      agentDir: options.stockAgentDir,
    },
    {
      cwd: options.cleanCwd,
      homeDir: options.cleanLaunch.root,
      agentDir: options.cleanLaunch.agentDir,
      packageDir: options.cleanLaunch.packageDir,
    },
  ];
  for (const run of runs) {
    const result = await _runRpcPrompt({
      execPath,
      cliPath: options.pi.cliPath,
      cwd: run.cwd,
      env: _buildMinimalEnv(run),
    });
    expect(result.code).toBe(0);
  }
  expect(await _snapshotTree(options.cwd)).toEqual(before);
  expect((await readdir(options.cwd)).sort()).toEqual(beforeEntries.sort());
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("createPrivateLaunch rpc isolation", () => {
  it("preserves hostile cwd and matches stock system prompt", async () => {
    const pi = await resolvePinnedPi();
    const [home, cwd, cleanHome, cleanCwd, stockHome] = await Promise.all([
      _makeTempDir("private-launch-home-"),
      _makeTempDir("private-launch-cwd-"),
      _makeTempDir("private-launch-clean-home-"),
      _makeTempDir("private-launch-clean-cwd-"),
      _makeTempDir("private-launch-stock-home-"),
    ]);
    const stockAgentDir = join(stockHome, "agent");
    await Promise.all([
      mkdir(stockAgentDir, { mode: 0o700 }),
      mkdir(join(cwd, ".pi", "commands"), { recursive: true }).then(() => {
        return Promise.all([
          writeFile(join(cwd, ".pi", "settings.json"), "{ invalid json"),
          writeFile(join(cwd, ".pi", "commands", "x.md"), "legacy command\n"),
          symlink(
            "/nonexistent/dangling-target",
            join(cwd, `.pi-isolated-${"a".repeat(32)}`),
          ),
        ]);
      }),
    ]);
    const [launch, cleanLaunch, server] = await Promise.all([
      createPrivateLaunch({ home, cwd, pi }),
      createPrivateLaunch({ home: cleanHome, cwd: cleanCwd, pi }),
      _startFakeOpenAiServer(),
    ]);
    try {
      await _runIsolationScenario({
        cwd,
        cleanCwd,
        stockHome,
        stockAgentDir,
        launch,
        cleanLaunch,
        pi,
        baseUrl: server.baseUrl,
      });
      await _assertPromptEquivalence(server.capturedSystemPrompts, {
        launchPackageDir: launch.packageDir,
        cleanPackageDir: cleanLaunch.packageDir,
        piRoot: pi.root,
        cwd,
        cleanCwd,
      });
    } finally {
      await server.close();
      await cleanLaunch.dispose();
      await launch.dispose();
    }
  }, 30_000);
});
