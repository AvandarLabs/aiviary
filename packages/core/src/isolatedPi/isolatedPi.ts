import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { resolveSessionArgs } from "../birdSessions/birdSessions.ts";
import { BRAND_ENV_VAR_NAME, brandToEnvValue } from "../brand/brand.ts";
import {
  parseIsolatedArgs,
  resolveLocalInputs,
} from "../isolatedArgs/isolatedArgs.ts";
import { BRANDING_EXTENSION_PATH, runPinnedPi } from "../launch/launch.ts";
import type { BirdDefinition, BirdIsolation } from "../launch/launch.ts";
import { resolvePinnedPi } from "../pinnedPi/pinnedPi.ts";
import { buildPiTheme } from "../piTheme/piTheme.ts";
import {
  createPrivateLaunch,
  verifyPrivateLaunchBeforeSpawn,
} from "../privateLaunch/privateLaunch.ts";

/** Fixed discovery-disabling flags passed to every isolated pi launch. */
export const ISOLATED_COMMON_FLAGS = [
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-extensions",
  "--no-mcp",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
] as const;

/** Exact evaluation output arguments allowed for birdless isolated runs. */
const BARE_EVAL_ARGS = ["--mode", "json", "--print"] as const;

/** Inherited environment keys permitted on an isolated child process. */
const ALLOWED_ENV_KEYS: readonly string[] = [
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLUMNS",
  "LINES",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "TZ",
  "PATH",
  "SHELL",
  "USER",
  "LOGNAME",
];

/** Private subdirectories allocated under each launch root with mode `0700`. */
const PRIVATE_SUBDIRS: readonly string[] = [
  "home",
  join("xdg", "config"),
  join("xdg", "cache"),
  join("xdg", "data"),
  join("xdg", "state"),
  "tmp",
];

/** Locked model identity shape shared with `BirdDefinition`. */
type LockedModel = Readonly<NonNullable<BirdDefinition["lockedModel"]>>;

/** A bird definition carrying a required isolated launch policy. */
export type IsolatedBirdDefinition = BirdDefinition & {
  isolation: BirdIsolation;
};

/** Options for invoking the verified pinned pi engine in an isolated view. */
export type IsolatedOptions = {
  /** Bird or evaluation home holding sessions and the private launch root. */
  home: string;
  /** Working directory preserved for the child process. */
  cwd: string;
  /** Inherited process environment (filtered strictly by allowlist). */
  env: Readonly<Record<string, string | undefined>>;
  /** User arguments (for birds) or exact evaluation output flags (when bare). */
  args: readonly string[];
  /** Fixed provider and model ID enforced via `--model` and `--models`. */
  lockedModel: LockedModel;
  /** Writes a fresh `models.json` into the private launch agent directory. */
  writeModels: (agentDir: string) => Promise<void>;
  /** Optional isolated bird whose explicit resources and brand are attached. */
  bird?: Readonly<IsolatedBirdDefinition>;
};

/** Options for constructing a sterile child environment from an allowlist. */
export type BuildIsolatedEnvOptions = {
  launchRoot: string;
  agentDir: string;
  packageDir: string;
  env: Readonly<Record<string, string | undefined>>;
  bird?: Readonly<IsolatedBirdDefinition>;
};

/** Explicit bird resources prepended to an isolated pi invocation. */
export type IsolatedBirdResources = {
  extensionPaths: readonly string[];
  systemPromptPath: string | undefined;
  themePath: string;
  themeName: string;
};

/** Options for assembling the ordered argv array for an isolated pi launch. */
export type BuildIsolatedArgsOptions = {
  lockedModel: LockedModel;
  sessionArgs: readonly string[];
  birdResources?: Readonly<IsolatedBirdResources>;
};

/** Options for running isolated pi after `parseIsolatedArgs` already ran. */
export type LaunchPreparedIsolatedOptions = Omit<IsolatedOptions, "args"> & {
  parsedArgs: readonly string[];
};

/** Options for running `pi --help` inside a private package view. */
export type RunIsolatedEngineHelpOptions = {
  home: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  bird?: Readonly<IsolatedBirdDefinition>;
};

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Resolves the caller's original home directory for local path expansion. */
function _resolveUserHome(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const value = env["HOME"];
  return value !== undefined && value !== "" ? value : homedir();
}

/**
 * Builds the isolated child environment from scratch, copying only allowlisted
 * terminal, locale, PATH, and shell keys plus private launch paths and
 * bird-only branding variables.
 *
 * @param options Private launch paths, inherited env, and optional bird.
 * @returns Sterile environment dictionary for spawning pinned pi.
 */
export function buildIsolatedEnv(
  options: Readonly<BuildIsolatedEnvOptions>,
): Record<string, string> {
  const { launchRoot, agentDir, packageDir, env, bird } = options;
  const childEnv: Record<string, string> = {};
  ALLOWED_ENV_KEYS.forEach((key) => {
    const value = env[key];
    if (value !== undefined) {
      childEnv[key] = value;
    }
  });
  const privateHome = join(launchRoot, "home");
  const privateTmp = join(launchRoot, "tmp");
  const baseEnv: Record<string, string> = {
    ...childEnv,
    HOME: privateHome,
    USERPROFILE: privateHome,
    XDG_CONFIG_HOME: join(launchRoot, "xdg", "config"),
    XDG_CACHE_HOME: join(launchRoot, "xdg", "cache"),
    XDG_DATA_HOME: join(launchRoot, "xdg", "data"),
    XDG_STATE_HOME: join(launchRoot, "xdg", "state"),
    TMPDIR: privateTmp,
    TMP: privateTmp,
    TEMP: privateTmp,
    PI_CODING_AGENT_DIR: agentDir,
    PI_PACKAGE_DIR: packageDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  };
  if (bird === undefined) {
    return baseEnv;
  }
  return {
    ...baseEnv,
    [BRAND_ENV_VAR_NAME]: brandToEnvValue(bird.brand),
    AIVIARY_BIRD_VERSION: bird.version,
  };
}

/**
 * Builds the ordered argument list for an isolated pinned pi child process.
 *
 * @param options Fixed model, resolved session args, and optional bird assets.
 * @returns Ordered argv array (excluding node and the pi CLI script).
 */
export function buildIsolatedArgs(
  options: Readonly<BuildIsolatedArgsOptions>,
): string[] {
  const { lockedModel, sessionArgs, birdResources } = options;
  const args: string[] = [];
  if (birdResources !== undefined) {
    birdResources.extensionPaths.forEach((extensionPath) => {
      args.push("--extension", extensionPath);
    });
    if (birdResources.systemPromptPath !== undefined) {
      args.push("--append-system-prompt", birdResources.systemPromptPath);
    }
    args.push(
      "--theme",
      birdResources.themePath,
      "--use-theme",
      birdResources.themeName,
    );
  }
  const modelPattern = `${lockedModel.provider}/${lockedModel.id}`;
  return [
    ...args,
    ...ISOLATED_COMMON_FLAGS,
    "--model",
    modelPattern,
    "--models",
    modelPattern,
    ...sessionArgs,
  ];
}

/** Creates sterile private directories and writes minimal disabled-analytics settings. */
async function _initializePrivateState(
  launchRoot: string,
  agentDir: string,
): Promise<void> {
  await mkdir(join(launchRoot, "xdg"), { mode: 0o700 });
  await Promise.all(
    PRIVATE_SUBDIRS.map((relativeDir) => {
      return mkdir(join(launchRoot, relativeDir), {
        recursive: true,
        mode: 0o700,
      });
    }),
  );
  await writeFile(
    join(agentDir, "settings.json"),
    `${JSON.stringify({ enableAnalytics: false }, undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

/** Verifies an optional path does not exist (including as a dangling symlink). */
async function _assertPathAbsent(
  targetPath: string,
  label: string,
): Promise<void> {
  try {
    await lstat(targetPath);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new Error(
    `Refusing occupied evaluation home: ${label} already exists at ${targetPath}.`,
  );
}

/** Rejects birdless runs when `home` already contains launch or session state. */
async function _assertFreshEvaluationHome(home: string): Promise<void> {
  let homeStats;
  try {
    homeStats = await lstat(home);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (homeStats.isSymbolicLink() || !homeStats.isDirectory()) {
    throw new Error(`Evaluation home must be a real directory: ${home}`);
  }
  const entries = await readdir(home);
  const existingLaunch = entries.find((entry) => {
    return entry === "launch" || entry.startsWith("launch-");
  });
  if (existingLaunch !== undefined) {
    throw new Error(
      `Refusing occupied evaluation home: ${existingLaunch} already exists in ${home}.`,
    );
  }
  await _assertPathAbsent(join(home, "agent", "sessions"), "agent/sessions");
  await _assertPathAbsent(
    join(home, "agent", "models.json"),
    "agent/models.json",
  );
}

/** Asserts birdless invocations pass only `--mode json --print`. */
function _assertBareEvalArgs(args: readonly string[]): void {
  const isExact =
    args.length === BARE_EVAL_ARGS.length &&
    BARE_EVAL_ARGS.every((expected, index) => {
      return args[index] === expected;
    });
  if (!isExact) {
    throw new Error(
      "Birdless isolated pi accepts only --mode json --print with fresh sessions.",
    );
  }
}

/** Checks packaged `SYSTEM.md` directly without scanning the bird directory. */
async function _resolvePackagedSystemPrompt(
  packageDir: string,
): Promise<string | undefined> {
  const candidate = join(packageDir, "SYSTEM.md");
  try {
    const stats = await lstat(candidate);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(
        `Packaged SYSTEM.md must be a regular file: ${candidate}`,
      );
    }
    return candidate;
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Writes the bird's generated theme exclusively and returns explicit asset paths. */
async function _prepareBirdResources(
  bird: Readonly<IsolatedBirdDefinition>,
  agentDir: string,
): Promise<IsolatedBirdResources> {
  const themesDir = join(agentDir, "themes");
  await mkdir(themesDir, { mode: 0o700 });
  const themePath = join(themesDir, `${bird.brand.name}.json`);
  await writeFile(
    themePath,
    `${JSON.stringify(buildPiTheme(bird.brand), undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  const explicitExtensions = (bird.extensionPaths ?? []).filter((entry) => {
    return entry !== BRANDING_EXTENSION_PATH;
  });
  const systemPromptPath = await _resolvePackagedSystemPrompt(bird.packageDir);
  return {
    extensionPaths: [BRANDING_EXTENSION_PATH, ...explicitExtensions],
    systemPromptPath,
    themePath,
    themeName: bird.brand.name,
  };
}

/** Ensures a caller's lockedModel matches `bird.lockedModel` when both are set. */
function _assertMatchingLockedModel(
  lockedModel: LockedModel,
  bird: Readonly<IsolatedBirdDefinition>,
): void {
  if (
    bird.lockedModel !== undefined &&
    (bird.lockedModel.provider !== lockedModel.provider ||
      bird.lockedModel.id !== lockedModel.id)
  ) {
    throw new Error(
      `Locked model mismatch: expected ${bird.lockedModel.provider}/${bird.lockedModel.id}, got ${lockedModel.provider}/${lockedModel.id}.`,
    );
  }
}

/**
 * Runs the pinned pi engine's `--help` inside a fresh private package view
 * without invoking model readiness, writing `models.json`, or using network.
 *
 * @param options Safe home, cwd, inherited env, and optional bird.
 * @returns The child exit code.
 */
export async function runIsolatedEngineHelp(
  options: Readonly<RunIsolatedEngineHelpOptions>,
): Promise<number> {
  const { home, cwd, env, bird } = options;
  const pi = await resolvePinnedPi();
  const launch = await createPrivateLaunch({ home, cwd, pi });
  try {
    await _initializePrivateState(launch.root, launch.agentDir);
    const childEnv = buildIsolatedEnv({
      launchRoot: launch.root,
      agentDir: launch.agentDir,
      packageDir: launch.packageDir,
      env,
      bird,
    });
    await verifyPrivateLaunchBeforeSpawn({ launch, cwd, pi });
    return await runPinnedPi({
      pi,
      args: [...ISOLATED_COMMON_FLAGS, "--help"],
      env: childEnv,
      cwd,
    });
  } finally {
    await launch.dispose();
  }
}

type PreparedInvocation = {
  args: string[];
  env: Record<string, string>;
};

type PrepareInvocationOptions = {
  home: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  parsedArgs: readonly string[];
  lockedModel: LockedModel;
  launchRoot: string;
  agentDir: string;
  packageDir: string;
  bird?: Readonly<IsolatedBirdDefinition>;
};

/** Resolves inputs, sessions, argv, and sterile env inside an active launch. */
async function _prepareInvocation(
  options: Readonly<PrepareInvocationOptions>,
): Promise<PreparedInvocation> {
  const { home, cwd, env, parsedArgs, lockedModel, bird } = options;
  const userHome = _resolveUserHome(env);
  const birdResources =
    bird === undefined
      ? undefined
      : await _prepareBirdResources(bird, options.agentDir);
  const resolvedInputs =
    bird === undefined
      ? parsedArgs
      : await resolveLocalInputs({
          args: parsedArgs,
          cwd,
          userHome,
          promptDir: join(options.launchRoot, "prompts"),
          allowedThemeNames: [bird.brand.name],
        });
  const sessionArgs = await resolveSessionArgs({
    home,
    cwd,
    args: resolvedInputs,
    packageDir: options.packageDir,
    userHome,
  });
  return {
    args: buildIsolatedArgs({ lockedModel, sessionArgs, birdResources }),
    env: buildIsolatedEnv({
      launchRoot: options.launchRoot,
      agentDir: options.agentDir,
      packageDir: options.packageDir,
      env,
      bird,
    }),
  };
}

/**
 * Executes an isolated pinned pi launch after its arguments have already been
 * parsed by `parseIsolatedArgs` (used by `runBird` to parse once).
 *
 * @param options Isolated launch options with already-parsed `parsedArgs`.
 * @returns The child exit code.
 */
export async function launchPreparedIsolatedPi(
  options: Readonly<LaunchPreparedIsolatedOptions>,
): Promise<number> {
  const { home, cwd, env, parsedArgs, lockedModel, writeModels, bird } =
    options;
  if (bird === undefined) {
    _assertBareEvalArgs(parsedArgs);
    await _assertFreshEvaluationHome(home);
  } else {
    _assertMatchingLockedModel(lockedModel, bird);
  }
  const pi = await resolvePinnedPi();
  const launch = await createPrivateLaunch({ home, cwd, pi });
  try {
    if (bird === undefined && basename(launch.root) !== "launch") {
      throw new Error(
        `Refusing fallback launch directory in evaluation mode: ${launch.root}`,
      );
    }
    await _initializePrivateState(launch.root, launch.agentDir);
    await writeModels(launch.agentDir);
    const invocation = await _prepareInvocation({
      home,
      cwd,
      env,
      parsedArgs,
      lockedModel,
      launchRoot: launch.root,
      agentDir: launch.agentDir,
      packageDir: launch.packageDir,
      bird,
    });
    await verifyPrivateLaunchBeforeSpawn({ launch, cwd, pi });
    return await runPinnedPi({
      pi,
      args: invocation.args,
      env: invocation.env,
      cwd,
    });
  } finally {
    await launch.dispose();
  }
}

/**
 * Runs the verified pinned pi engine in a fresh private launch view without
 * ambient discovery, persistent settings merges, or inherited credentials.
 *
 * @param options Isolated home, cwd, env, args, locked model, and model writer.
 * @returns The child exit code.
 */
export async function runIsolatedPi(
  options: Readonly<IsolatedOptions>,
): Promise<number> {
  const { args, bird, ...rest } = options;
  if (bird === undefined) {
    return launchPreparedIsolatedPi({ ...rest, parsedArgs: args });
  }
  const parsed = parseIsolatedArgs(args);
  if (parsed.request === "pi-help") {
    return runIsolatedEngineHelp({
      home: rest.home,
      cwd: rest.cwd,
      env: rest.env,
      bird,
    });
  }
  if (parsed.request === "model-flag") {
    throw new Error(
      `The model is fixed to ${rest.lockedModel.provider}/${rest.lockedModel.id}.`,
    );
  }
  if (parsed.request !== "launch") {
    throw new Error(
      `Use runBird to handle ${parsed.request} requests for ${bird.brand.name}.`,
    );
  }
  return launchPreparedIsolatedPi({ ...rest, bird, parsedArgs: parsed.args });
}
