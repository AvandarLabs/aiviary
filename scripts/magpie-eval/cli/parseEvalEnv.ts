import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";

const DEFAULT_OLLAMA_UPSTREAM = "http://127.0.0.1:11434" as const;
const DOCKER_HOST_RE = /^(?:unix|tcp|http|https|ssh|fd|npipe):\/\/[^\0\r\n]+$/;

/** Environment variable names forbidden as overrides on `magpie-eval`. */
export const DISALLOWED_EVAL_ENV_KEYS = [
  "MAGPIE_MODEL",
  "MAGPIE_EVAL_MODEL",
  "PI_MODEL",
  "OLLAMA_MODEL",
  "MAGPIE_TASKS",
  "MAGPIE_TASK",
  "MAGPIE_EVAL_TASKS",
  "MAGPIE_EVAL_TASK",
  "MAGPIE_TIER",
  "MAGPIE_EVAL_TIER",
  "MAGPIE_SKIP_GATES",
  "MAGPIE_ALLOW_NETWORK",
] as const;

/** Validated operator environment parsed once at the CLI entry point. */
export type EvalEnv = {
  dockerHost?: string;
  uvPythonInstallDir?: string;
  ollamaUpstream: URL;
  noColor: boolean;
  path?: string;
};

/** Returns true iff `host` is loopback or a local RFC1918 IPv4 address. */
function _isAllowedLocalHostLiteral(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
    return true;
  }
  const bare =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "::1") {
    return true;
  }
  if (isIP(bare) !== 4) {
    return false;
  }
  const octets = bare.split(".").map(Number);
  const [firstOctet = -1, secondOctet = -1] = octets;
  return (
    firstOctet === 127 ||
    firstOctet === 10 ||
    (firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31) ||
    (firstOctet === 192 && secondOctet === 168)
  );
}

/** Validates an explicit local `http://` Ollama upstream origin URL string. */
function _parseLocalUpstreamUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (error: unknown) {
    throw new Error(
      "MAGPIE_OLLAMA_UPSTREAM must be a valid local http:// URL.",
      { cause: error },
    );
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(
      "MAGPIE_OLLAMA_UPSTREAM must be a plain http://host:port origin with no credentials or path.",
    );
  }
  if (!_isAllowedLocalHostLiteral(parsed.hostname)) {
    throw new Error(
      `MAGPIE_OLLAMA_UPSTREAM must target a local host, got "${parsed.hostname}".`,
    );
  }
  return parsed;
}

/** Validates a clean absolute host directory path (no NUL/CR/LF or `..`). */
function _isSafeAbsoluteDir(value: string): boolean {
  if (
    value === "" ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n") ||
    !isAbsolute(value)
  ) {
    return false;
  }
  return !value.split(/[/\\]/).includes("..");
}

const EVAL_ENV_INPUT_SCHEMA = z.strictObject({
  DOCKER_HOST: z
    .string()
    .regex(DOCKER_HOST_RE, "DOCKER_HOST must be a valid Docker endpoint URI.")
    .optional(),
  UV_PYTHON_INSTALL_DIR: z
    .string()
    .refine(
      _isSafeAbsoluteDir,
      "UV_PYTHON_INSTALL_DIR must be a clean absolute directory path.",
    )
    .optional(),
  MAGPIE_OLLAMA_UPSTREAM: z
    .string()
    .min(1)
    .default(DEFAULT_OLLAMA_UPSTREAM)
    .transform(_parseLocalUpstreamUrl),
  NO_COLOR: z.string().optional(),
  PATH: z
    .string()
    .refine((value) => {
      return !value.includes("\0");
    }, "PATH must not contain NUL bytes.")
    .optional(),
});

/** Normalizes an optional env value, turning empty/whitespace to undefined. */
function _trimmedOptional(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Rejects any disallowed model, task, tier, or gate override env variable. */
function _assertNoDisallowedEnvOverrides(
  rawEnv: Readonly<Record<string, string | undefined>>,
): void {
  const present = DISALLOWED_EVAL_ENV_KEYS.find((key) => {
    const value = rawEnv[key];
    return value !== undefined && value.trim() !== "";
  });
  if (present !== undefined) {
    throw new Error(
      `Disallowed environment override ${present} is rejected; model, tasks, tiers, and gates are locked.`,
    );
  }
}

/**
 * Validates operator environment variables once at the CLI entry boundary
 * using Zod, rejecting disallowed model/task/tier/gate overrides and invalid
 * paths or non-local upstream URLs.
 *
 * @param rawEnv Raw process environment record.
 * @returns Validated `EvalEnv` object to pass down to `runEval`.
 */
export function parseEvalEnv(
  rawEnv: Readonly<Record<string, string | undefined>>,
): EvalEnv {
  _assertNoDisallowedEnvOverrides(rawEnv);
  const parsed = EVAL_ENV_INPUT_SCHEMA.parse({
    DOCKER_HOST: _trimmedOptional(rawEnv["DOCKER_HOST"]),
    UV_PYTHON_INSTALL_DIR: _trimmedOptional(rawEnv["UV_PYTHON_INSTALL_DIR"]),
    MAGPIE_OLLAMA_UPSTREAM: _trimmedOptional(rawEnv["MAGPIE_OLLAMA_UPSTREAM"]),
    NO_COLOR: rawEnv["NO_COLOR"],
    PATH: _trimmedOptional(rawEnv["PATH"]),
  });
  return {
    dockerHost: parsed.DOCKER_HOST,
    uvPythonInstallDir: parsed.UV_PYTHON_INSTALL_DIR,
    ollamaUpstream: parsed.MAGPIE_OLLAMA_UPSTREAM,
    noColor: parsed.NO_COLOR !== undefined && parsed.NO_COLOR !== "",
    path: parsed.PATH,
  };
}
