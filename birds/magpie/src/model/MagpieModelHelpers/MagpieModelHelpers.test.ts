import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkMagpieModel,
  MAGPIE_MODEL,
  writeMagpieModelsConfig,
} from "./MagpieModelHelpers.ts";
import { MAGPIE_MODEL as PRESCRIBED_MODEL } from "../prescription/prescription.ts";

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

describe("checkMagpieModel", () => {
  it("accepts the required local model when Ollama reports the bare ID", async () => {
    const result = await checkMagpieModel(async () => {
      return Response.json({
        models: [{ name: "inkling-2-mini-128k" }],
      });
    });

    expect(result).toEqual({ available: true });
  });

  it("accepts the required local model when Ollama reports the latest tag", async () => {
    const result = await checkMagpieModel(async () => {
      return Response.json({
        models: [{ name: "inkling-2-mini-128k:latest" }],
      });
    });

    expect(result).toEqual({ available: true });
  });

  it.each([
    "inkling-2-mini-128k:dev",
    "inkling-2-mini-128k:latest:latest",
    " inkling-2-mini-128k",
    "inkling-2-mini-128k ",
    "inkling-2-mini-128k:latest ",
  ])("rejects non-prescribed tag or whitespace variant %j", async (name) => {
    const result = await checkMagpieModel(async () => {
      return Response.json({ models: [{ name }] });
    });

    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("inkling-2-mini-128k"),
    });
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

  it("denies HTTP redirects and passes redirect: error with a timeout signal", async () => {
    let seenInit: RequestInit | undefined;
    const result = await checkMagpieModel(async (_input, init) => {
      seenInit = init;
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.invalid/api/tags" },
      });
    });

    expect(seenInit?.redirect).toBe("error");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("redirect"),
    });
  });
});
