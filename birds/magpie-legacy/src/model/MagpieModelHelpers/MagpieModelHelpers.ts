import { mkdir, writeFile } from "node:fs/promises";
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

function _buildFailure(message: string, fix: string): OllamaModelPayloadResult {
  return { kind: "failure", readiness: { available: false, message, fix } };
}

function _isRedirectResponse(response: Response): boolean {
  return (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

async function _fetchOllamaModelPayload(
  fetcher: typeof fetch,
): Promise<OllamaModelPayloadResult> {
  let response: Response;
  try {
    response = await fetcher(OLLAMA_TAGS_URL, {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
  } catch (error: unknown) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    return _buildFailure(
      `Ollama is unavailable at http://localhost:11434${detail}.`,
      "Start the local server with `ollama serve`, then retry.",
    );
  }
  if (_isRedirectResponse(response)) {
    return _buildFailure(
      "Ollama returned a redirect while listing models; redirects are denied.",
      "Point Ollama directly at http://localhost:11434 without redirects, then retry Magpie Legacy.",
    );
  }
  if (!response.ok) {
    return _buildFailure(
      `Ollama returned HTTP ${response.status} while listing models.`,
      "Check the local Ollama server, then retry Magpie Legacy.",
    );
  }
  try {
    return { kind: "payload", payload: await response.json() };
  } catch {
    return _buildFailure(
      "Ollama returned an unreadable model list.",
      "Check the local Ollama server, then retry Magpie Legacy.",
    );
  }
}

/**
 * Writes Magpie Legacy's fixed Ollama-only `models.json` exclusively into a fresh
 * private agent directory without reading or merging persistent registries.
 *
 * @param agentDir Fresh private pi agent directory for this launch.
 */
export async function writeMagpieModelsConfig(agentDir: string): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const config = {
    providers: {
      [MAGPIE_MODEL.provider]: {
        baseUrl: MAGPIE_MODEL.baseUrl,
        api: MAGPIE_MODEL.api,
        apiKey: MAGPIE_MODEL.apiKey,
        models: [
          {
            id: MAGPIE_MODEL.id,
            name: MAGPIE_MODEL.id,
            input: ["text"],
            contextWindow: MAGPIE_MODEL.contextWindow,
            maxTokens: MAGPIE_MODEL.maxTokens,
            compat: { maxTokensField: "max_tokens" },
          },
        ],
      },
    },
  };
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

/**
 * Checks whether Ollama has Magpie Legacy's prescribed model, with actionable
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
      fix: "Check the local Ollama server, then retry Magpie Legacy.",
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
