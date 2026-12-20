import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BirdBrand } from "../../brand/brand.ts";
import { runIsolatedPi } from "../../index.ts";
import type { IsolatedOptions } from "../../index.ts";

const BRAND: BirdBrand = {
  name: "wren",
  displayName: "Wren",
  tagline: "A small isolated test bird.",
  art: ["(o>"],
  banner: ["WREN"],
  palette: { accent: "#ffcc00", secondary: "#00ccff" },
  workingMessage: "Hopping...",
};

const LOCKED_MODEL = {
  provider: "ollama",
  id: "inkling-2-mini-128k",
} as const;

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function _writeFixedModels(agentDir: string): Promise<void> {
  const payload = {
    providers: {
      ollama: {
        baseUrl: "http://localhost:11434/v1",
        api: "openai-completions",
        apiKey: "ollama",
        models: [
          {
            id: LOCKED_MODEL.id,
            name: LOCKED_MODEL.id,
            input: ["text"],
            contextWindow: 131072,
            maxTokens: 32768,
            compat: { maxTokensField: "max_tokens" },
          },
        ],
      },
    },
  };
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(payload, undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("runIsolatedPi", () => {
  it("starts without touching persistent provider state", async () => {
    const root = await _makeTempDir("isolated-pi-");
    const home = join(root, "wren-home");
    const cwd = join(root, "project");
    const packageDir = join(root, "wren-pkg");
    const ambientAgent = join(home, "agent");
    await mkdir(ambientAgent, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(join(packageDir, "extensions"), { recursive: true });
    const originalModels = Buffer.from("{corrupt models");
    const originalSettings = Buffer.from("{corrupt settings");
    await writeFile(join(ambientAgent, "models.json"), originalModels);
    await writeFile(join(ambientAgent, "settings.json"), originalSettings);
    await writeFile(join(packageDir, "SYSTEM.md"), "# Wren\n");
    await writeFile(
      join(packageDir, "extensions", "ambient-ignored.ts"),
      "throw new Error('must not be scanned');\n",
    );

    const capturePath = join(root, "captured.json");
    const probeExt = join(root, "probe.mjs");
    await writeFile(
      probeExt,
      `
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      export default function (pi) {
        pi.on("session_start", (_event, ctx) => {
          const agentDir = process.env.PI_CODING_AGENT_DIR;
          const models = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
          const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
          writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
            providers: models.providers,
            settings,
            prompt: ctx.getSystemPrompt(),
            agentDir,
            packageDir: process.env.PI_PACKAGE_DIR,
            openaiKey: process.env.OPENAI_API_KEY ?? null,
          }));
          ctx.shutdown();
        });
      }
      `,
    );

    const checkModel = vi.fn(async () => {
      return { available: true as const };
    });
    const options: IsolatedOptions = {
      home,
      cwd,
      env: {
        PATH: process.env["PATH"],
        HOME: root,
        OPENAI_API_KEY: "should-not-leak",
      },
      args: [
        "--mode",
        "rpc",
        "--no-session",
        "--append-system-prompt",
        "--agent-dir",
        "--extension",
        probeExt,
      ],
      lockedModel: LOCKED_MODEL,
      writeModels: _writeFixedModels,
      bird: {
        brand: BRAND,
        packageDir,
        version: "0.1.0",
        extensionPaths: [],
        lockedModel: LOCKED_MODEL,
        isolation: {
          writeModels: _writeFixedModels,
          checkModel,
        },
      },
    };

    const exitCode = await runIsolatedPi(options);
    expect(exitCode).toBe(0);
    const savedModels = await readFile(join(ambientAgent, "models.json"));
    const savedSettings = await readFile(join(ambientAgent, "settings.json"));
    expect(savedModels).toEqual(originalModels);
    expect(savedSettings).toEqual(originalSettings);
    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      providers: Record<string, unknown>;
      settings: Record<string, unknown>;
      prompt: string;
      agentDir: string;
      openaiKey: string | null;
    };
    expect(Object.keys(captured.providers)).toEqual(["ollama"]);
    expect(captured.settings).toEqual({ enableAnalytics: false });
    expect(captured.prompt).toContain("# Wren");
    expect(captured.prompt).toContain("--agent-dir");
    expect(captured.openaiKey).toBeNull();
    expect(captured.agentDir).not.toBe(ambientAgent);
    // Private launch directory is disposed after exit.
    const homeEntries = await readdir(home);
    expect(homeEntries).toEqual(["agent"]);
    const tagsCallsOnHelp = checkModel.mock.calls.length;
    expect(tagsCallsOnHelp).toBe(0);
  }, 20000);

  it("restricts birdless runs to the evaluation output form and fresh sessions", async () => {
    const root = await _makeTempDir("isolated-bare-");
    const home = join(root, "bare-home");
    const cwd = join(root, "app");
    await mkdir(cwd, { recursive: true });

    await expect(
      runIsolatedPi({
        home,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--no-session"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow();

    await mkdir(join(home, "agent", "sessions"), { recursive: true });
    await expect(
      runIsolatedPi({
        home,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow();

    const abandonedHome = join(root, "abandoned");
    await mkdir(join(abandonedHome, "launch"), { recursive: true });
    await expect(
      runIsolatedPi({
        home: abandonedHome,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow();

    const strayHome = join(root, "stray-home");
    await mkdir(strayHome, { recursive: true });
    await writeFile(join(strayHome, "stray.txt"), "occupied");
    await expect(
      runIsolatedPi({
        home: strayHome,
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow(/occupied/i);

    const realTarget = join(root, "real-target");
    const linkParent = join(root, "link-parent");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, linkParent);
    await expect(
      runIsolatedPi({
        home: join(linkParent, "nested", "eval-home"),
        cwd,
        env: { PATH: process.env["PATH"] },
        args: ["--mode", "json", "--print"],
        lockedModel: LOCKED_MODEL,
        writeModels: _writeFixedModels,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(await readdir(realTarget)).toEqual([]);
  });
});
