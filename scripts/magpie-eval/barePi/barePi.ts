import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Output, runIsolatedPi } from "@avandar/aiviary-core";

/** Evaluated comparison arm identifier (A = bare-pi, B = magpie-legacy). */
export type Arm = "bare-pi" | "magpie-legacy";

/** Pinned Node.js executable path inside sterile M2 evaluation containers. */
export const EVAL_NODE_PATH = "/opt/m2/bin/node" as const;

/** Read-only staged workspace root inside sterile M2 evaluation containers. */
export const EVAL_WORKSPACE_ROOT = "/opt/m2/workspace" as const;

/** Fresh per-slot evaluation home inside sterile M2 evaluation containers. */
export const EVAL_HOME_DIR = "/run/m2/home" as const;

/** Fixed task working directory inside sterile M2 evaluation containers. */
export const EVAL_CWD = "/app" as const;

/** Fixed PATH used in sterile M2 evaluation wrapper environments. */
export const EVAL_PATH =
  "/opt/m2/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" as const;

/** Optional environment variable overriding the bare-pi home outside `/run/m2/home`. */
export const BARE_PI_HOME_ENV_VAR = "MAGPIE_EVAL_HOME" as const;

/** Fixed local model identity shared by both evaluation arms. */
export const BARE_PI_LOCKED_MODEL = {
  provider: "ollama",
  id: "inkling-2-mini-128k",
} as const;

const BARE_PI_WRAPPER_PATH = `${EVAL_WORKSPACE_ROOT}/scripts/magpie-eval/barePi/main.ts`;
const LEGACY_WRAPPER_PATH = `${EVAL_WORKSPACE_ROOT}/birds/magpie-legacy/src/main.ts`;
const MAX_TASK_STDIN_BYTES = 1024 * 1024;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Runtime paths injected by the `barePi` entry point or tests. */
export type BarePiRuntimeOptions = {
  home?: string;
  cwd?: string;
  path?: string;
  isStdinTty?: boolean;
};

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Validates that `value` is a clean absolute path with no `..` or NUL bytes. */
function _assertCleanAbsolute(value: string, label: string): void {
  if (value === "" || value.includes("\0") || !isAbsolute(value)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (value.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
}

/**
 * Returns the absolute Node binary, staged wrapper entry point, and exact
 * fixed arguments for an evaluation arm.
 *
 * @param arm Target evaluation arm (`"bare-pi"` or `"magpie-legacy"`).
 * @returns Direct argv array (no shell).
 */
export function buildArmArgv(arm: Arm): string[] {
  if (arm === "bare-pi") {
    return [EVAL_NODE_PATH, BARE_PI_WRAPPER_PATH];
  }
  if (arm === "magpie-legacy") {
    return [EVAL_NODE_PATH, LEGACY_WRAPPER_PATH, "--mode", "json", "--print"];
  }
  throw new Error(`Unsupported evaluation arm: ${String(arm)}`);
}

/**
 * Builds the sterile wrapper environment applied before Node starts for either
 * evaluation arm (including B's local Ollama tags readiness check).
 *
 * @param options Target arm, optional evaluation home override, and optional PATH.
 * @returns Minimal sterile environment dictionary.
 */
export function buildSterileArmEnv(
  options: Readonly<{ arm: Arm; home?: string; path?: string }>,
): Record<string, string> {
  const { arm, home = EVAL_HOME_DIR, path = EVAL_PATH } = options;
  _assertCleanAbsolute(home, "evaluation home");
  const baseEnv: Record<string, string> = {
    PATH: path,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    HOME: "/nonexistent",
  };
  if (arm === "magpie-legacy") {
    return { ...baseEnv, MAGPIE_LEGACY_HOME: home };
  }
  if (arm === "bare-pi") {
    return home === EVAL_HOME_DIR
      ? baseEnv
      : { ...baseEnv, [BARE_PI_HOME_ENV_VAR]: home };
  }
  throw new Error(`Unsupported evaluation arm: ${String(arm)}`);
}

/**
 * Ensures `home` is either absent or an empty non-symlink directory before an
 * evaluation wrapper starts, rejecting preexisting sessions or package views.
 *
 * @param home Candidate evaluation home directory.
 */
export async function assertUnoccupiedEvalHome(home: string): Promise<void> {
  _assertCleanAbsolute(home, "evaluation home");
  let stats;
  try {
    stats = await lstat(home);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Evaluation home must be a real directory: ${home}`);
  }
  const entries = await readdir(home);
  if (entries.length > 0) {
    throw new Error(
      `Refusing occupied evaluation home ${home} (found ${entries[0]}).`,
    );
  }
}

/**
 * Validates raw task prompt bytes destined for wrapper stdin (non-empty, valid
 * UTF-8, no NUL bytes, and at most 1 MiB).
 *
 * @param bytes Candidate raw stdin bytes.
 * @returns Independent `Buffer` copy of the validated bytes.
 */
export function validateTaskStdinBytes(bytes: Uint8Array): Buffer {
  if (bytes.byteLength === 0) {
    throw new Error("Task prompt stdin bytes must not be empty.");
  }
  if (bytes.byteLength > MAX_TASK_STDIN_BYTES) {
    throw new Error("Task prompt stdin bytes exceed the 1 MiB limit.");
  }
  if (bytes.includes(0)) {
    throw new Error("Task prompt stdin bytes must not contain NUL bytes.");
  }
  UTF8_DECODER.decode(bytes);
  return Buffer.from(bytes);
}

/**
 * Writes arm A's independent Ollama-only `models.json` exclusively into a
 * fresh private agent directory without referencing any bird package.
 *
 * @param agentDir Fresh private pi agent directory for this launch.
 */
export async function writeBarePiModelsConfig(agentDir: string): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const config = {
    providers: {
      ollama: {
        baseUrl: "http://localhost:11434/v1",
        api: "openai-completions",
        apiKey: "ollama",
        models: [
          {
            id: BARE_PI_LOCKED_MODEL.id,
            name: BARE_PI_LOCKED_MODEL.id,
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
    `${JSON.stringify(config, undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

/** Prints a `bare-pi` error message and returns exit code `1`. */
function _failBarePi(message: string, fix: string): number {
  Output.error({ command: "bare-pi", message, fix });
  return 1;
}

/**
 * Runs the verified pinned pi engine in birdless isolated mode with an owned
 * Ollama-only `models.json` writer and a fresh on-disk session. Rejects every
 * command-line argument and any occupied evaluation home.
 *
 * @param argv Raw CLI arguments after the wrapper path (must be empty).
 * @param runtime Optional runtime overrides supplied by `main.ts` or tests.
 * @returns Child exit code, or `1` when validation or launch fails.
 */
export async function runBarePi(
  argv: readonly string[],
  runtime: Readonly<BarePiRuntimeOptions> = {},
): Promise<number> {
  if (argv.length > 0) {
    return _failBarePi(
      "bare-pi accepts no arguments; pass task bytes on stdin only.",
      `Run \`${EVAL_NODE_PATH} ${BARE_PI_WRAPPER_PATH}\` with no arguments.`,
    );
  }
  if (runtime.isStdinTty === true) {
    return _failBarePi(
      "bare-pi requires non-interactive task bytes piped on stdin.",
      "Pipe validated UTF-8 task bytes on stdin instead of attaching a TTY.",
    );
  }
  const home = runtime.home ?? EVAL_HOME_DIR;
  const cwd = runtime.cwd ?? EVAL_CWD;
  try {
    _assertCleanAbsolute(cwd, "cwd");
    await assertUnoccupiedEvalHome(home);
    const sterileEnv = buildSterileArmEnv({
      arm: "bare-pi",
      home,
      path: runtime.path,
    });
    return await runIsolatedPi({
      home,
      cwd,
      env: sterileEnv,
      args: ["--mode", "json", "--print"],
      lockedModel: BARE_PI_LOCKED_MODEL,
      writeModels: writeBarePiModelsConfig,
    });
  } catch (error: unknown) {
    return _failBarePi(
      error instanceof Error ? error.message : String(error),
      "Supply an empty fresh evaluation home and verified pi distribution, then retry.",
    );
  }
}
