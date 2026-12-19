import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { constants, homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND_ENV_VAR_NAME, brandToEnvValue } from "../brand/brand.ts";
import type { BirdBrand } from "../brand/brand.ts";
import type { BirdSkillPolicy } from "../home/home.ts";
import type { PinnedPi } from "../pinnedPi/pinnedPi.ts";

/** The pi package every bird runs on. */
export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/** Result of checking whether a bird's fixed model is ready to serve. */
export type BirdModelReadiness =
  | { available: true }
  | { available: false; message: string; fix: string };

/**
 * Callbacks supplied by a bird that opts into isolated per-launch execution.
 */
export type BirdIsolation = {
  /** Writes the bird's fresh `models.json` into the private agent directory. */
  writeModels: (agentDir: string) => Promise<void>;
  /** Checks model readiness before starting a session (skipped for help). */
  checkModel: () => Promise<BirdModelReadiness>;
};

/**
 * A bird: its brand, and the package directory its resources live in.
 *
 * Inside `packageDir`, a bird may ship any of:
 * - `SYSTEM.md`: appended to pi's system prompt.
 * - `extensions/*.ts`: pi extensions, loaded after the branding one.
 * - `skills/`: skills only this bird gets.
 * - `prompts/`: prompt templates only this bird gets.
 */
export type BirdDefinition = {
  brand: BirdBrand;
  packageDir: string;
  /** The bird's version, shown in its header and by `--version`. */
  version: string;
  /** Which skills the bird loads besides its own. Defaults to `everything`. */
  skillPolicy?: BirdSkillPolicy;
  /** The only model this bird may use, when it has a fixed model. */
  lockedModel?: { provider: string; id: string };
  /** Additional extensions outside the bird's auto-discovered directory. */
  extensionPaths?: readonly string[];
  /** Opt-in isolated launch policy that avoids ambient discovery and merges. */
  isolation?: BirdIsolation;
};

/** The resources a bird ships, found on disk. */
export type BirdResources = {
  systemPromptPath: string | undefined;
  extensionPaths: string[];
  skillsDir: string | undefined;
  promptsDir: string | undefined;
};

/** The directory holding this package (`packages/core`). */
const CORE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The extension every bird loads first: its header, title, and theme. */
export const BRANDING_EXTENSION_PATH = join(
  CORE_DIR,
  "extensions",
  "branding.ts",
);

/**
 * The bird's home directory: `$<NAME>_HOME` when set, `~/.<name>` otherwise.
 * pi's own state (settings, sessions, logins, packages) lives in its `agent/`
 * subdirectory, so a bird never shares any of it with plain pi.
 *
 * @param options The bird's name, the environment, and the home directory.
 * @returns The bird's home directory.
 */
export function resolveBirdHome(options: {
  name: string;
  env: Readonly<Record<string, string | undefined>>;
  userHome?: string;
}): string {
  const { name, env, userHome = homedir() } = options;
  const override = env[buildHomeEnvVarName(name)];
  return override !== undefined && override !== ""
    ? resolve(override)
    : join(userHome, `.${name}`);
}

/**
 * The prefix a bird's own environment variables carry: `CROW_`. A bird reads
 * its home from `<PREFIX>HOME` and pi's settings from `<PREFIX><SETTING>`, so
 * no variable meant for one bird (or for plain pi) reaches another.
 *
 * @param name The bird's command name.
 * @returns The prefix.
 */
export function buildEnvPrefix(name: string): string {
  return `${name.toUpperCase().replaceAll("-", "_")}_`;
}

/**
 * The environment variable that moves a bird's home: `CROW_HOME`.
 *
 * @param name The bird's command name.
 * @returns The variable's name.
 */
export function buildHomeEnvVarName(name: string): string {
  return `${buildEnvPrefix(name)}HOME`;
}

/**
 * Finds the resources a bird ships in its package directory.
 *
 * @param packageDir The bird's package directory.
 * @param additionalExtensionPaths Extra extensions outside its `extensions/`.
 * @returns What exists, ready to hand to pi.
 */
export function findBirdResources(
  packageDir: string,
  additionalExtensionPaths: readonly string[] = [],
): BirdResources {
  const systemPromptPath = join(packageDir, "SYSTEM.md");
  const extensionsDir = join(packageDir, "extensions");
  const skillsDir = join(packageDir, "skills");
  const promptsDir = join(packageDir, "prompts");
  const extensionPaths = existsSync(extensionsDir)
    ? readdirSync(extensionsDir)
        .filter((file) => {
          return file.endsWith(".ts") && !file.endsWith(".test.ts");
        })
        .sort()
        .map((file) => {
          return join(extensionsDir, file);
        })
    : [];
  return {
    systemPromptPath: existsSync(systemPromptPath)
      ? systemPromptPath
      : undefined,
    extensionPaths: [...extensionPaths, ...additionalExtensionPaths],
    skillsDir: existsSync(skillsDir) ? skillsDir : undefined,
    promptsDir: existsSync(promptsDir) ? promptsDir : undefined,
  };
}

/**
 * The arguments pi is started with: the bird's resources first, then
 * everything the person typed, unchanged.
 *
 * @param options The bird's resources, optional fixed model, and user args.
 * @returns pi's arguments.
 */
export function buildPiArgs(options: {
  resources: Readonly<BirdResources>;
  /** The only model this bird may use. */
  lockedModel?: Readonly<NonNullable<BirdDefinition["lockedModel"]>>;
  userArgs: readonly string[];
}): string[] {
  const { resources, lockedModel, userArgs } = options;
  const args = ["--extension", BRANDING_EXTENSION_PATH];
  resources.extensionPaths.forEach((path) => {
    args.push("--extension", path);
  });
  if (resources.systemPromptPath !== undefined) {
    args.push("--append-system-prompt", resources.systemPromptPath);
  }
  if (resources.skillsDir !== undefined) {
    args.push("--skill", resources.skillsDir);
  }
  if (resources.promptsDir !== undefined) {
    args.push("--prompt-template", resources.promptsDir);
  }
  if (lockedModel !== undefined) {
    const modelPattern = `${lockedModel.provider}/${lockedModel.id}`;
    args.push("--model", modelPattern, "--models", modelPattern);
  }
  return [...args, ...userArgs];
}

/** The prefix of every variable pi reads for its own configuration. */
const PI_ENV_PREFIX = "PI_";

/**
 * The environment pi runs in, which keeps every bird independent.
 *
 * - Every inherited `PI_*` variable is dropped: it was set for plain pi, or by
 *   a parent pi session, and must not configure a bird. Left in,
 *   `PI_CODING_AGENT_SESSION_DIR` alone would make every bird share one
 *   session store.
 * - The bird's own variables become pi's: `CROW_OFFLINE=1` reaches crow's pi
 *   as `PI_OFFLINE=1`, and no other bird sees it.
 * - The home is always the bird's (`PI_CODING_AGENT_DIR`), and the brand and
 *   version are handed to the branding extension.
 * - Everything else (`PATH`, provider keys such as `ANTHROPIC_API_KEY`) is
 *   the person's shell environment and passes through unchanged.
 *
 * @param options The bird, its home, and the inherited environment.
 * @returns pi's environment.
 */
export function buildPiEnv(options: {
  bird: Readonly<BirdDefinition>;
  birdHome: string;
  env: Readonly<Record<string, string | undefined>>;
}): Record<string, string | undefined> {
  const { bird, birdHome, env } = options;
  const birdPrefix = buildEnvPrefix(bird.brand.name);
  const piEnv: Record<string, string | undefined> = {};
  Object.entries(env).forEach(([key, value]) => {
    if (!key.startsWith(PI_ENV_PREFIX)) {
      piEnv[key] = value;
    }
  });
  Object.entries(env).forEach(([key, value]) => {
    if (
      key.startsWith(birdPrefix) &&
      key !== buildHomeEnvVarName(bird.brand.name)
    ) {
      piEnv[`${PI_ENV_PREFIX}${key.slice(birdPrefix.length)}`] = value;
    }
  });
  return {
    ...piEnv,
    PI_CODING_AGENT_DIR: join(birdHome, "agent"),
    // pi's update notice would tell people to update "pi", not the bird.
    PI_SKIP_VERSION_CHECK: piEnv["PI_SKIP_VERSION_CHECK"] ?? "1",
    [BRAND_ENV_VAR_NAME]: brandToEnvValue(bird.brand),
    AIVIARY_BIRD_VERSION: bird.version,
  };
}

/** Where the copy of pi this package depends on is, and which version. */
export type PiPackage = { cliPath: string; version: string };

/** Locates pi's package root, CLI path, and declared version from core. */
function _findPiPackage(): PiPackage & { root: string } {
  const entry = fileURLToPath(import.meta.resolve(PI_PACKAGE_NAME));
  let dir = dirname(entry);
  while (dir !== dirname(dir)) {
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        name?: string;
        version?: string;
        bin?: Record<string, string>;
      };
      if (manifest.name === PI_PACKAGE_NAME && manifest.bin?.["pi"]) {
        return {
          root: dir,
          cliPath: join(dir, manifest.bin["pi"]),
          version: manifest.version ?? "unknown",
        };
      }
    }
    dir = dirname(dir);
  }
  throw new Error(`could not find the ${PI_PACKAGE_NAME} package`);
}

/**
 * Finds the copy of pi this package depends on.
 *
 * @returns The absolute path of pi's CLI script, and pi's version.
 */
export function resolvePiPackage(): PiPackage {
  const { cliPath, version } = _findPiPackage();
  return { cliPath, version };
}

/**
 * Finds the directory containing the `package.json` of core's pi dependency.
 *
 * @returns The resolved package root directory before symlink canonicalization.
 */
export function resolvePiPackageRoot(): string {
  return _findPiPackage().root;
}

/** Termination signals shielded and forwarded to a pinned pi child process. */
export const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
];

/** Active process-level signal shield spanning private launch setup and disposal. */
export type SignalShield = {
  /** Returns the first termination signal observed while shielded, if any. */
  getSignal: () => NodeJS.Signals | undefined;
  /** Registers a child-forwarding listener and returns its detach callback. */
  attach: (onSignal: (signal: NodeJS.Signals) => void) => () => void;
  /** Removes the underlying `process` signal listeners. */
  detach: () => void;
};

/** Options for invoking a verified pinned pi distribution directly. */
export type PinnedPiRunOptions = {
  pi: Readonly<PinnedPi>;
  args: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  stdio?: "inherit" | "ignore";
  /** Optional validated bytes piped to child stdin (switches stdin to `"pipe"`). */
  stdinInput?: Uint8Array;
  /** Optional outer signal shield kept active across setup and disposal. */
  signalShield?: Readonly<SignalShield>;
};

/**
 * Installs `SIGINT`, `SIGTERM`, and `SIGHUP` listeners that record the first
 * received signal and forward signals to attached child handlers until detached.
 *
 * @returns Signal shield handle with `getSignal`, `attach`, and `detach`.
 */
export function createSignalShield(): SignalShield {
  let receivedSignal: NodeJS.Signals | undefined;
  let isDetached = false;
  const subscribers = new Set<(signal: NodeJS.Signals) => void>();
  const listeners = FORWARDED_SIGNALS.map((signal) => {
    const onSignal = (): void => {
      if (receivedSignal === undefined) {
        receivedSignal = signal;
      }
      subscribers.forEach((subscriber) => {
        subscriber(signal);
      });
    };
    process.on(signal, onSignal);
    return { signal, onSignal };
  });
  return {
    getSignal: () => {
      return receivedSignal;
    },
    attach: (subscriber) => {
      subscribers.add(subscriber);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    detach: () => {
      if (isDetached) {
        return;
      }
      isDetached = true;
      subscribers.clear();
      listeners.forEach(({ signal, onSignal }) => {
        process.off(signal, onSignal);
      });
    },
  };
}

type SpawnPinnedOptions = {
  execPath: string;
  realCliPath: string;
  args: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  stdio: "inherit" | "ignore";
  stdinInput?: Uint8Array;
  signalShield?: Readonly<SignalShield>;
};

/** Writes `stdinInput` to a piped child stdin while guarding against early `EPIPE`. */
function _writeOptionalStdin(
  stdin: NodeJS.WritableStream | null,
  stdinInput: Uint8Array | undefined,
): void {
  if (stdinInput !== undefined && stdin !== null) {
    stdin.on("error", () => {});
    stdin.end(stdinInput);
  }
}

/** Sends `signal` to `child` when it has not yet exited, ignoring races. */
function _forwardSignalToChild(
  child: ReturnType<typeof spawn>,
  signal: NodeJS.Signals,
): void {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // Child may have exited before the signal was delivered.
    }
  }
}

/** Spawns a pinned child, writes optional stdin, forwards signals, and waits for exit. */
function _spawnWithSignalForwarding(
  options: Readonly<SpawnPinnedOptions>,
): Promise<number> {
  const { execPath, realCliPath, args, env, cwd, stdio, stdinInput } = options;
  const ownsShield = options.signalShield === undefined;
  const shield = options.signalShield ?? createSignalShield();
  const pendingSignal = shield.getSignal();
  if (pendingSignal !== undefined) {
    if (ownsShield) {
      shield.detach();
    }
    return Promise.resolve(signalToExitCode(pendingSignal));
  }
  return new Promise((resolvePromise, reject) => {
    const child = spawn(execPath, [realCliPath, ...args], {
      stdio: stdinInput !== undefined ? ["pipe", "inherit", "inherit"] : stdio,
      env,
      cwd,
      shell: false,
    });
    _writeOptionalStdin(child.stdin, stdinInput);
    const detachChild = shield.attach((signal) => {
      _forwardSignalToChild(child, signal);
    });
    const cleanup = (): void => {
      detachChild();
      if (ownsShield) {
        shield.detach();
      }
    };
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      resolvePromise(signal ? signalToExitCode(signal) : (code ?? 0));
    });
  });
}

/**
 * Runs a verified pinned pi binary using the canonical Node executable and
 * verified real CLI path, without a shell or PATH lookup, forwarding
 * termination signals and waiting for the child to exit.
 *
 * @param options Verified pi metadata, argv array, environment, and cwd.
 * @returns The child process exit code, or `128 + signal` on signal exit.
 */
export async function runPinnedPi(
  options: Readonly<PinnedPiRunOptions>,
): Promise<number> {
  const { pi, args, env, cwd, stdio = "inherit" } = options;
  if (
    pi.version !== "1.8.0" ||
    !isAbsolute(pi.root) ||
    !isAbsolute(pi.cliPath)
  ) {
    throw new Error(
      "Refusing to run unverified or non-absolute pinned pi path.",
    );
  }
  const [execPath, realRoot, realCliPath] = await Promise.all([
    realpath(process.execPath),
    realpath(pi.root),
    realpath(pi.cliPath),
  ]);
  const expectedCliPath = join(realRoot, "dist", "bundle", "cli.js");
  if (
    !isAbsolute(execPath) ||
    realRoot !== pi.root ||
    realCliPath !== pi.cliPath ||
    realCliPath !== expectedCliPath
  ) {
    throw new Error(
      "Pinned pi executable path does not match its verified real path.",
    );
  }
  return _spawnWithSignalForwarding({
    execPath,
    realCliPath,
    args,
    env,
    cwd,
    stdio,
    stdinInput: options.stdinInput,
    signalShield: options.signalShield,
  });
}

/**
 * Runs pi as the bird, attached to this terminal, and resolves with its exit
 * code. A signal that ends pi ends with the conventional `128 + signal` code.
 *
 * @param options pi's arguments and environment.
 * @returns pi's exit code.
 */
export function runPi(options: {
  args: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
}): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [resolvePiPackage().cliPath, ...options.args],
      {
        stdio: "inherit",
        env: options.env,
      },
    );
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      resolvePromise(signal ? signalToExitCode(signal) : (code ?? 0));
    });
  });
}

/** Converts a terminating POSIX signal into its conventional `128 + n` exit code. */
export function signalToExitCode(signal: NodeJS.Signals): number {
  return 128 + (constants.signals[signal] ?? 1);
}
