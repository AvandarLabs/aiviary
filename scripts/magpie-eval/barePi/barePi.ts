import {
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, normalize, parse, sep } from "node:path";
import type { Readable } from "node:stream";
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
const DARWIN_SYSTEM_LINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

/** Runtime paths injected by the `barePi` entry point or tests. */
export type BarePiRuntimeOptions = {
  home?: string;
  cwd?: string;
  path?: string;
  isStdinTty?: boolean;
  stdinStream?: Readable;
  stdinInput?: Uint8Array;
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

/** Allows macOS's root-owned `/var`, `/tmp`, and `/etc` OS aliases only. */
async function _isAllowedDarwinSystemLink(prefix: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = DARWIN_SYSTEM_LINKS[prefix];
  if (expectedTarget === undefined) {
    return false;
  }
  const [stats, target] = await Promise.all([lstat(prefix), readlink(prefix)]);
  return stats.isSymbolicLink() && stats.uid === 0 && target === expectedTarget;
}

/** Walks existing path prefixes from root without creating dirs or following user symlinks. */
async function _walkExistingPrefixes(
  prefixes: readonly string[],
  index: number,
  parentCanonical: string,
): Promise<string | undefined> {
  const prefix = prefixes[index];
  if (prefix === undefined) {
    return parentCanonical;
  }
  let stats;
  try {
    stats = await lstat(prefix);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    const darwinTarget = DARWIN_SYSTEM_LINKS[prefix];
    if (
      darwinTarget !== undefined &&
      (await _isAllowedDarwinSystemLink(prefix))
    ) {
      return _walkExistingPrefixes(
        prefixes,
        index + 1,
        join("/", darwinTarget),
      );
    }
    throw new Error(`Evaluation home must not traverse a symlink: ${prefix}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(
      `Evaluation home contains a non-directory segment: ${prefix}`,
    );
  }
  return _walkExistingPrefixes(
    prefixes,
    index + 1,
    join(parentCanonical, basename(prefix)),
  );
}

/** Validates every existing ancestor of `home`; returns canonical `home` iff it exists. */
async function _resolveExistingEvalHome(
  home: string,
): Promise<string | undefined> {
  _assertCleanAbsolute(home, "evaluation home");
  const normalized = normalize(home);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error("Evaluation home must not be the filesystem root.");
  }
  const trimmed = normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
  const parts = trimmed
    .slice(root.length)
    .split(sep)
    .filter((part) => {
      return part.length > 0;
    });
  const prefixes = parts.reduce<string[]>(
    (acc, part) => {
      return [...acc, join(acc[acc.length - 1] ?? root, part)];
    },
    [root],
  );
  const expectedCanonical = await _walkExistingPrefixes(prefixes, 1, root);
  if (expectedCanonical === undefined) {
    return undefined;
  }
  const actualCanonical = await realpath(trimmed);
  if (actualCanonical !== expectedCanonical) {
    throw new Error(`Evaluation home canonical path drifted: ${home}`);
  }
  return actualCanonical;
}

/**
 * Ensures `home` traverses no user symlinks and is either absent or an empty
 * directory before an evaluation wrapper starts, rejecting preexisting state.
 *
 * @param home Candidate evaluation home directory.
 */
export async function assertUnoccupiedEvalHome(home: string): Promise<void> {
  const canonicalHome = await _resolveExistingEvalHome(home);
  if (canonicalHome === undefined) {
    return;
  }
  const entries = await readdir(canonicalHome);
  if (entries.length > 0) {
    throw new Error(
      `Refusing occupied evaluation home ${home} (found ${entries[0]}).`,
    );
  }
}

/** Converts a stream chunk to a `Buffer` clamped to `remaining` bytes. */
function _clampChunk(
  chunk: Buffer | Uint8Array | string,
  remaining: number,
): Buffer {
  const buf =
    typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
  return buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
}

/**
 * Reads piped stdin up to `maxBytes + 1` bytes, aborting and rejecting as soon
 * as the input exceeds `maxBytes`.
 *
 * @param stream Readable stream supplying task prompt bytes.
 * @param maxBytes Maximum permitted byte count (defaults to 1 MiB).
 * @returns Raw buffered bytes (at most `maxBytes`).
 */
export function readBoundedStdin(
  stream: Readable,
  maxBytes = MAX_TASK_STDIN_BYTES,
): Promise<Buffer> {
  const cap = maxBytes + 1;
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (error?: Error, result?: Buffer): void => {
      if (settled) {
        return;
      }
      settled = true;
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      if (error !== undefined) {
        reject(error);
      } else {
        resolvePromise(result ?? Buffer.alloc(0));
      }
    };
    const onData = (chunk: Buffer | Uint8Array | string): void => {
      const slice = _clampChunk(chunk, cap - total);
      chunks.push(slice);
      total += slice.byteLength;
      if (total > maxBytes) {
        stream.pause();
        stream.destroy();
        finish(new Error("Task prompt stdin bytes exceed the 1 MiB limit."));
      }
    };
    const onEnd = (): void => {
      finish(undefined, Buffer.concat(chunks, total));
    };
    const onError = (error: Error): void => {
      finish(error);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

/**
 * Validates raw task prompt bytes destined for wrapper stdin (non-empty,
 * non-whitespace, valid UTF-8, no NUL bytes, and at most 1 MiB).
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
  const decoded = UTF8_DECODER.decode(bytes);
  if (decoded.trim().length === 0) {
    throw new Error("Task prompt stdin bytes must not be whitespace-only.");
  }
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

/** Reads and validates task stdin bytes from `runtime` or piped `process.stdin`. */
async function _readValidatedTaskStdin(
  runtime: Readonly<BarePiRuntimeOptions>,
): Promise<Buffer> {
  const raw =
    runtime.stdinInput !== undefined
      ? runtime.stdinInput
      : await readBoundedStdin(runtime.stdinStream ?? process.stdin);
  return validateTaskStdinBytes(raw);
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
    const stdinInput = await _readValidatedTaskStdin(runtime);
    const env = buildSterileArmEnv({
      arm: "bare-pi",
      home,
      path: runtime.path,
    });
    return await runIsolatedPi({
      home,
      cwd,
      env,
      args: ["--mode", "json", "--print"],
      lockedModel: BARE_PI_LOCKED_MODEL,
      writeModels: writeBarePiModelsConfig,
      stdinInput,
    });
  } catch (error: unknown) {
    return _failBarePi(
      error instanceof Error ? error.message : String(error),
      "Supply an empty fresh evaluation home and verified pi distribution, then retry.",
    );
  }
}
