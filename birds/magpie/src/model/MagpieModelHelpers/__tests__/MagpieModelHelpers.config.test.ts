import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAGPIE_MODEL,
  writeMagpieModelsConfig,
} from "../MagpieModelHelpers.ts";
import { MAGPIE_MODEL as PRESCRIBED_MODEL } from "../../prescription/prescription.ts";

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
  it("writes the fixed loopback Ollama model contract with 0600 permissions", async () => {
    const parentDir = await _buildTemporaryDirectory();
    const agentDir = join(parentDir, "agent");

    await writeMagpieModelsConfig(agentDir);

    const registryPath = join(agentDir, "models.json");
    const agentInfo = await stat(agentDir);
    const registryInfo = await stat(registryPath);
    expect(agentInfo.mode & 0o777).toBe(0o700);
    expect(registryInfo.mode & 0o777).toBe(0o600);

    const config = JSON.parse(await readFile(registryPath, "utf8")) as {
      providers: Record<
        string,
        Record<string, unknown> & { models: Array<Record<string, unknown>> }
      >;
    };
    expect(config).toEqual({
      providers: {
        ollama: {
          baseUrl: "http://127.0.0.1:11434/v1",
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
    const provider = config.providers["ollama"];
    const model = provider?.models[0];
    expect(provider).toBeDefined();
    expect(model).toBeDefined();
    expect(provider).not.toHaveProperty("digest");
    expect(provider).not.toHaveProperty("thinking");
    expect(provider).not.toHaveProperty("origin");
    expect(model).not.toHaveProperty("digest");
    expect(model).not.toHaveProperty("thinking");
    expect(model).not.toHaveProperty("origin");
    expect(model?.["id"]).toBe(MAGPIE_MODEL.id);
    expect(model?.["name"]).toBe(MAGPIE_MODEL.id);
    expect(MAGPIE_MODEL).toBe(PRESCRIBED_MODEL);
  });

  it("fails exclusively when models.json already exists without overwriting it", async () => {
    const agentDir = await _buildTemporaryDirectory();
    const registryPath = join(agentDir, "models.json");
    const existing = JSON.stringify({
      providers: {
        example: {
          baseUrl: "https://api.example.test/v1",
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "example-model", name: "Example Model" }],
        },
      },
    });
    await writeFile(registryPath, existing);

    await expect(writeMagpieModelsConfig(agentDir)).rejects.toThrow();

    await expect(readFile(registryPath, "utf8")).resolves.toBe(existing);
  });

  it("does not replace an unreadable existing model registry", async () => {
    const agentDir = await _buildTemporaryDirectory();
    const registryPath = join(agentDir, "models.json");
    await writeFile(registryPath, "not json");

    await expect(writeMagpieModelsConfig(agentDir)).rejects.toThrow();

    await expect(readFile(registryPath, "utf8")).resolves.toBe("not json");
  });
});
