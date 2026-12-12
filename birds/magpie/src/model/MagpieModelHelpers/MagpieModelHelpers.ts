import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Magpie's prescribed local model and its Ollama-compatible API settings. */
export const MAGPIE_MODEL = {
  provider: "ollama",
  id: "inkling-2-mini-128k",
  baseUrl: "http://localhost:11434/v1",
  api: "openai-completions",
  apiKey: "ollama",
  contextWindow: 131072,
  maxTokens: 32768,
} as const;

const OLLAMA_TAGS_URL = "http://localhost:11434/api/tags";

type MagpieModelReadiness =
  | { available: true }
  | { available: false; message: string; fix: string };

type OllamaModelPayloadResult =
  | { kind: "payload"; payload: unknown }
  | {
      kind: "failure";
      readiness: Exclude<MagpieModelReadiness, { available: true }>;
    };

function _isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function _readExistingModelConfig(
  agentDir: string,
): Promise<Record<string, unknown>> {
  let config: unknown;
  try {
    config = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8"));
  } catch (error: unknown) {
    if (_isRecord(error) && error["code"] === "ENOENT") {
      return {};
    }
    throw error;
  }
  if (!_isRecord(config)) {
    throw new Error("Magpie's models.json must contain a JSON object.");
  }
  if (config["providers"] !== undefined && !_isRecord(config["providers"])) {
    throw new Error("Magpie's models.json providers must be a JSON object.");
  }
  return config;
}

function _getOllamaModelNamesFromPayload(
  payload: unknown,
): string[] | undefined {
  if (!_isRecord(payload) || !Array.isArray(payload["models"])) {
    return undefined;
  }
  const models: unknown[] = payload["models"];
  const modelNames = models.flatMap((model) => {
    if (!_isRecord(model) || typeof model["name"] !== "string") {
      return [];
    }
    return [model["name"]];
  });
  return modelNames.length === models.length ? modelNames : undefined;
}

async function _fetchOllamaModelPayload(
  fetcher: typeof fetch,
): Promise<OllamaModelPayloadResult> {
  let response: Response;
  try {
    response = await fetcher(OLLAMA_TAGS_URL, {
      signal: AbortSignal.timeout(3000),
    });
  } catch (error: unknown) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    return {
      kind: "failure",
      readiness: {
        available: false,
        message: `Ollama is unavailable at http://localhost:11434${detail}.`,
        fix: "Start the local server with `ollama serve`, then retry.",
      },
    };
  }
  if (!response.ok) {
    return {
      kind: "failure",
      readiness: {
        available: false,
        message: `Ollama returned HTTP ${response.status} while listing models.`,
        fix: "Check the local Ollama server, then retry Magpie.",
      },
    };
  }
  try {
    return { kind: "payload", payload: await response.json() };
  } catch {
    return {
      kind: "failure",
      readiness: {
        available: false,
        message: "Ollama returned an unreadable model list.",
        fix: "Check the local Ollama server, then retry Magpie.",
      },
    };
  }
}

/**
 * Refreshes Magpie's fixed model entry while preserving other provider
 * configurations in its agent directory.
 *
 * @param agentDir Magpie's pi configuration directory.
 */
export async function writeMagpieModelsConfig(agentDir: string): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  const existingConfig = await _readExistingModelConfig(agentDir);
  const existingProviders = existingConfig["providers"];
  const config = {
    ...existingConfig,
    providers: {
      ...(_isRecord(existingProviders) ? existingProviders : {}),
      [MAGPIE_MODEL.provider]: {
        baseUrl: MAGPIE_MODEL.baseUrl,
        api: MAGPIE_MODEL.api,
        apiKey: MAGPIE_MODEL.apiKey,
        models: [
          {
            id: MAGPIE_MODEL.id,
            name: MAGPIE_MODEL.id,
            contextWindow: MAGPIE_MODEL.contextWindow,
            maxTokens: MAGPIE_MODEL.maxTokens,
            input: ["text"],
            compat: { maxTokensField: "max_tokens" },
          },
        ],
      },
    },
  };
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(config, null, 2)}\n`,
  );
}

/**
 * Checks whether Ollama has Magpie's prescribed model, with actionable
 * diagnostics when a local session cannot start.
 *
 * @param fetcher Fetch implementation, defaulting to the global fetch.
 * @returns Whether Magpie can start, with an actionable diagnostic on failure.
 */
export async function checkMagpieModel(
  fetcher: typeof fetch = fetch,
): Promise<MagpieModelReadiness> {
  const payloadResult = await _fetchOllamaModelPayload(fetcher);
  if (payloadResult.kind === "failure") {
    return payloadResult.readiness;
  }
  const modelNames = _getOllamaModelNamesFromPayload(payloadResult.payload);
  if (modelNames === undefined) {
    return {
      available: false,
      message: "Ollama returned an invalid model list.",
      fix: "Check the local Ollama server, then retry Magpie.",
    };
  }

  const hasMagpieModel = modelNames.some((name) => {
    return name === MAGPIE_MODEL.id || name.startsWith(`${MAGPIE_MODEL.id}:`);
  });
  return hasMagpieModel
    ? { available: true }
    : {
        available: false,
        message: `Ollama does not have ${MAGPIE_MODEL.id}.`,
        fix: `Create a Modelfile with FROM inkling-2-mini and PARAMETER num_ctx 131072, then run \`ollama create ${MAGPIE_MODEL.id} -f Modelfile\`.`,
      };
}
