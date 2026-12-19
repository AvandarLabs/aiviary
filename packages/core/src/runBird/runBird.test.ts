import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BirdBrand } from "../brand/brand.ts";
import { parseBirdRequest, runBird } from "../index.ts";
import { buildBirdHelp } from "./runBird.ts";

const BRAND: BirdBrand = {
  name: "wren",
  displayName: "Wren",
  tagline: "A small test bird.",
  art: ["(o>"],
  banner: ["WREN"],
  palette: { accent: "#ffcc00", secondary: "#00ccff" },
  workingMessage: "Hopping...",
};

describe("parseBirdRequest", () => {
  it("launches pi when there is nothing special to do", () => {
    expect(parseBirdRequest([])).toBe("launch");
    expect(parseBirdRequest(["-c", "--model", "opus"])).toBe("launch");
  });

  it("refuses model-selection flags for a bird with a locked model", () => {
    const lockedModel = { provider: "ollama", id: "inkling-2-mini-128k" };

    expect(parseBirdRequest(["--model", "openai/gpt-4o"], lockedModel)).toBe(
      "model-flag",
    );
    expect(parseBirdRequest(["--models", "openai/*"], lockedModel)).toBe(
      "model-flag",
    );
    expect(parseBirdRequest(["--provider", "openai"], lockedModel)).toBe(
      "model-flag",
    );
    expect(
      parseBirdRequest(["--", "--model", "in the prompt"], lockedModel),
    ).toBe("launch");
  });

  it("lets help win over every other argument", () => {
    expect(parseBirdRequest(["--model", "opus", "-h"])).toBe("help");
    expect(parseBirdRequest(["--pi-help", "--help"])).toBe("help");
  });

  it("ignores options that come after --, which pi reads as a message", () => {
    expect(parseBirdRequest(["--", "--help"])).toBe("launch");
  });

  it("answers the version only when it is the whole request", () => {
    expect(parseBirdRequest(["--version"])).toBe("version");
    expect(parseBirdRequest(["-v"])).toBe("version");
    expect(parseBirdRequest(["--pi-help"])).toBe("pi-help");
  });
});

describe("buildBirdHelp", () => {
  it("names the bird, its home variable, and worked examples", () => {
    const help = buildBirdHelp({
      brand: BRAND,
      packageDir: "/b",
      version: "1.0.0",
    });
    expect(help).toContain("Wren: A small test bird.");
    expect(help).toContain("wren [options]");
    expect(help).toContain("WREN_HOME");
    expect(help).toContain("WREN_<SETTING>");
    expect(help).toContain("independent agent");
    expect(help).toContain("~/.wren");
    expect(help).toContain("Examples:");
  });

  it("describes a locked model instead of advertising model selection", () => {
    const help = buildBirdHelp({
      brand: BRAND,
      packageDir: "/b",
      version: "1.0.0",
      lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
    });

    expect(help).toContain("Fixed model: ollama/inkling-2-mini-128k");
    expect(help).not.toContain("--model <pattern>");
  });

  it("describes isolated home, history, explicit inputs, and denied options", () => {
    const help = buildBirdHelp({
      brand: BRAND,
      packageDir: "/b",
      version: "1.0.0",
      lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
      isolation: {
        writeModels: async () => {},
        checkModel: async () => {
          return { available: true };
        },
      },
    });

    expect(help).toContain("WREN_HOME");
    expect(help).not.toContain("WREN_<SETTING>");
    expect(help).not.toContain("/login");
    expect(help).not.toContain("models.json");
    expect(help).toContain("agent/sessions");
    expect(help).toContain("--agent-dir");
    expect(help).toContain("--session-dir");
    expect(help).toContain("--api-key");
    expect(help).toContain("--skill");
    expect(help).toContain("--approve");
  });
});

describe("runBird isolation policy dispatch", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      tempDirs.splice(0).map((dir) => {
        return rm(dir, { recursive: true, force: true });
      }),
    );
  });

  it("does no home preparation or model checks on help, version, or pi-help", async () => {
    const root = await mkdtemp(join(tmpdir(), "run-bird-iso-"));
    tempDirs.push(root);
    const home = join(root, "wren-home");
    const writeModels = vi.fn(async () => {});
    const checkModel = vi.fn(async () => {
      return { available: true as const };
    });
    const bird = {
      brand: BRAND,
      packageDir: join(root, "pkg"),
      version: "0.1.0",
      lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
      isolation: { writeModels, checkModel },
    };
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => {
        return true;
      });
    vi.spyOn(process.stderr, "write").mockImplementation(() => {
      return true;
    });
    const prevHome = process.env["WREN_HOME"];
    process.env["WREN_HOME"] = home;
    try {
      expect(await runBird(bird, ["--help"])).toBe(0);
      expect(await runBird(bird, ["--version"])).toBe(0);
      expect(await runBird(bird, ["--name", "--", "--model=x"])).toBe(1);
      expect(await runBird(bird, ["--agent-dir", "/tmp/evil"])).toBe(1);
      expect(await runBird(bird, ["install", "npm:evil"])).toBe(1);
      await mkdir(home, { recursive: true });
      expect(await runBird(bird, ["--pi-help"])).toBe(0);
      expect(writeModels).not.toHaveBeenCalled();
      expect(checkModel).not.toHaveBeenCalled();
      expect(stdoutSpy).toHaveBeenCalled();
    } finally {
      if (prevHome === undefined) {
        delete process.env["WREN_HOME"];
      } else {
        process.env["WREN_HOME"] = prevHome;
      }
    }
  }, 20000);

  it("reports checkModel failure without launching pi", async () => {
    const root = await mkdtemp(join(tmpdir(), "run-bird-fail-"));
    tempDirs.push(root);
    const prevHome = process.env["WREN_HOME"];
    process.env["WREN_HOME"] = join(root, "wren-home");
    const writeModels = vi.fn(async () => {});
    const checkModel = vi.fn(async () => {
      return {
        available: false as const,
        message: "Ollama is down.",
        fix: "Start ollama serve.",
      };
    });
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      const code = await runBird(
        {
          brand: BRAND,
          packageDir: "/nonexistent",
          version: "0.1.0",
          lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
          isolation: { writeModels, checkModel },
        },
        ["--mode", "rpc", "--no-session"],
      );
      expect(code).toBe(1);
      expect(checkModel).toHaveBeenCalledTimes(1);
      expect(writeModels).not.toHaveBeenCalled();
      expect(stderrChunks.join("")).toContain("Ollama is down.");
      expect(stderrChunks.join("")).toContain("Start ollama serve.");
    } finally {
      if (prevHome === undefined) {
        delete process.env["WREN_HOME"];
      } else {
        process.env["WREN_HOME"] = prevHome;
      }
    }
  });

  it("preserves settings, keys, and discovered resources for opt-out birds", async () => {
    const root = await mkdtemp(join(tmpdir(), "run-bird-optout-"));
    tempDirs.push(root);
    const home = join(root, "wren-home");
    const pkg = join(root, "wren-pkg");
    const capturePath = join(root, "capture.json");
    await mkdir(join(home, "agent"), { recursive: true });
    await mkdir(join(pkg, "extensions"), { recursive: true });
    await writeFile(
      join(home, "agent", "settings.json"),
      JSON.stringify({ customKey: "kept" }),
    );
    await writeFile(join(pkg, "SYSTEM.md"), "# OptOutWren\n");
    await writeFile(
      join(pkg, "extensions", "probe.ts"),
      `
      import { writeFileSync } from "node:fs";
      export default function (pi) {
        pi.on("session_start", (_event, ctx) => {
          writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
            apiKey: process.env.OPENAI_API_KEY,
            offline: process.env.PI_OFFLINE,
            agentDir: process.env.PI_CODING_AGENT_DIR,
            prompt: ctx.getSystemPrompt(),
          }));
          ctx.shutdown();
        });
      }
      `,
    );
    const indexPath = fileURLToPath(new URL("../index.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { runBird } from ${JSON.stringify(indexPath)};
        process.exitCode = await runBird({
          brand: ${JSON.stringify(BRAND)},
          packageDir: ${JSON.stringify(pkg)},
          version: "1.0.0",
        }, ["--mode", "rpc", "--no-session"]);
        `,
      ],
      {
        env: {
          ...process.env,
          WREN_HOME: home,
          WREN_OFFLINE: "1",
          OPENAI_API_KEY: "optout-key",
        },
        encoding: "utf8",
        timeout: 15000,
        input: "",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      apiKey: string;
      offline: string;
      agentDir: string;
      prompt: string;
    };
    expect(captured.apiKey).toBe("optout-key");
    expect(captured.offline).toBe("1");
    expect(captured.agentDir).toBe(join(home, "agent"));
    expect(captured.prompt).toContain("# OptOutWren");
    const savedSettings = JSON.parse(
      await readFile(join(home, "agent", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(savedSettings["customKey"]).toBe("kept");
  }, 20000);
});
