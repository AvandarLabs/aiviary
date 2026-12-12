import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkMagpieModel,
  writeMagpieModelsConfig,
} from "./MagpieModelHelpers.ts";

const temporaryDirectories: string[] = [];

async function _buildTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "magpie-model-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => {
      return rm(directory, { recursive: true, force: true });
    }),
  );
});

describe("writeMagpieModelsConfig", () => {
  it("writes the fixed Ollama model contract into the agent home", async () => {
    const agentDir = await _buildTemporaryDirectory();

    await writeMagpieModelsConfig(agentDir);

    const config: unknown = JSON.parse(
      await readFile(join(agentDir, "models.json"), "utf8"),
    );
    expect(config).toEqual({
      providers: {
        ollama: {
          baseUrl: "http://localhost:11434/v1",
          api: "openai-completions",
          apiKey: "ollama",
          models: [
            {
              id: "inkling-2-mini-128k",
              name: "inkling-2-mini-128k",
              contextWindow: 131072,
              maxTokens: 32768,
              input: ["text"],
              compat: { maxTokensField: "max_tokens" },
            },
          ],
        },
      },
    });
  });

  it("preserves other provider configurations when refreshing Magpie's model", async () => {
    const agentDir = await _buildTemporaryDirectory();
    const otherProvider = {
      baseUrl: "https://api.example.test/v1",
      api: "openai-completions",
      apiKey: "test-key",
      models: [{ id: "example-model", name: "Example Model" }],
    };
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { example: otherProvider } }),
    );

    await writeMagpieModelsConfig(agentDir);

    const config: unknown = JSON.parse(
      await readFile(join(agentDir, "models.json"), "utf8"),
    );
    expect(config).toMatchObject({
      providers: { example: otherProvider },
    });
  });

  it("does not replace an unreadable existing model registry", async () => {
    const agentDir = await _buildTemporaryDirectory();
    const registryPath = join(agentDir, "models.json");
    await writeFile(registryPath, "not json");

    await expect(writeMagpieModelsConfig(agentDir)).rejects.toThrow();

    await expect(readFile(registryPath, "utf8")).resolves.toBe("not json");
  });
});

describe("checkMagpieModel", () => {
  it("accepts the required local model when Ollama reports the latest tag", async () => {
    const result = await checkMagpieModel(async () => {
      return Response.json({
        models: [{ name: "inkling-2-mini-128k:latest" }],
      });
    });

    expect(result).toEqual({ available: true });
  });

  it("names the server fix when Ollama is unavailable", async () => {
    const result = await checkMagpieModel(async () => {
      throw new Error("connection refused");
    });

    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("Ollama"),
      fix: expect.stringContaining("ollama serve"),
    });
  });

  it("names the required model creation fix when the model is missing", async () => {
    const result = await checkMagpieModel(async () => {
      return Response.json({ models: [{ name: "inkling-2-mini" }] });
    });

    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("inkling-2-mini-128k"),
      fix: expect.stringContaining("num_ctx 131072"),
    });
  });
});
