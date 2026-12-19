import { homedir } from "node:os";
import { prepareBirdHome } from "../home/home.ts";
import { parseIsolatedArgs } from "../isolatedArgs/isolatedArgs.ts";
import {
  launchPreparedIsolatedPi,
  runIsolatedEngineHelp,
} from "../isolatedPi/isolatedPi.ts";
import type { IsolatedBirdDefinition } from "../isolatedPi/isolatedPi.ts";
import {
  buildEnvPrefix,
  buildHomeEnvVarName,
  buildPiArgs,
  buildPiEnv,
  findBirdResources,
  resolveBirdHome,
  resolvePiPackage,
  runPi,
} from "../launch/launch.ts";
import type { BirdDefinition } from "../launch/launch.ts";
import { Output } from "../output/output.ts";

/** What a bird's command line asks for. */
export type BirdRequest =
  | "help"
  | "version"
  | "pi-help"
  | "model-flag"
  | "launch";

/** Whether argv contains a model-selection flag before `--`. */
function _hasModelSelectionFlag(options: readonly string[]): boolean {
  return options.some((argument) => {
    return ["--model", "--models", "--provider"].some((flag) => {
      return argument === flag || argument.startsWith(`${flag}=`);
    });
  });
}

/**
 * Decides what a bird's arguments ask for. Help wins over everything, and
 * nothing after `--` counts, because pi treats it as a message.
 *
 * @param argv The arguments after the command name.
 * @returns What to do.
 */
export function parseBirdRequest(
  argv: readonly string[],
  lockedModel?: Readonly<NonNullable<BirdDefinition["lockedModel"]>>,
): BirdRequest {
  const endOfOptions = argv.indexOf("--");
  const options = endOfOptions === -1 ? argv : argv.slice(0, endOfOptions);
  if (options.includes("-h") || options.includes("--help")) {
    return "help";
  }
  if (options.includes("--pi-help")) {
    return "pi-help";
  }
  if (
    options.length === 1 &&
    (options[0] === "-v" || options[0] === "--version")
  ) {
    return "version";
  }
  if (lockedModel !== undefined && _hasModelSelectionFlag(options)) {
    return "model-flag";
  }
  return "launch";
}

/** Builds the history, input, denial, and environment sections for isolated help. */
function _buildIsolatedHelpDetails(name: string): string {
  const homeVar = buildHomeEnvVarName(name);
  return `History:
  Sessions stay under ~/.${name}/agent/sessions/ (override with ${homeVar}).
  Use -c, -r, --session, --fork, or --no-session; ${name} never auto-resumes.
  Each launch uses a fresh private launch directory that is removed on exit.

Explicit inputs (single launch only):
  Local --skill, -e/--extension, --prompt-template, --theme, --use-theme
  (matching a built-in, ${name}, or explicit --theme), --system-prompt,
  --append-system-prompt, and @file are resolved before isolation. Pass \`--\`
  before literal prompt text that resembles a flag.

Denied options:
  --model, --models, --provider, --agent-dir, --session-dir, --api-key,
  nonlocal package specifiers, and management commands (auth, config, install,
  remove, uninstall, update, list, mcp) are refused. -a/--approve is ignored
  before \`--\`.

Environment:
  ${homeVar.padEnd(20)} Where ${name} stores session history and temporary
                       private launch directories (default: ~/.${name}).
                       Inherited PI_*, ${buildEnvPrefix(name)}*, proxy, and credential
                       variables are not forwarded to the engine.`;
}

/** Builds `--help` text for a bird opting into isolated per-launch execution. */
function _buildIsolatedBirdHelp(bird: Readonly<BirdDefinition>): string {
  const { name, displayName, tagline } = bird.brand;
  const modelLine =
    bird.lockedModel === undefined
      ? "  Fixed model required for isolated launches."
      : `  Fixed model: ${bird.lockedModel.provider}/${bird.lockedModel.id}.
                       Model-selection flags are refused.`;
  return `${displayName}: ${tagline}

Usage:
  ${name} [options] [@files...] [messages...]

${displayName} runs in an isolated launch environment on the pinned pi coding
agent. Ambient pi, home, and project discovery are disabled, and persistent
settings or provider registries are not read or merged. Run \`${name} --pi-help\`
to list pi engine options in that same private view.

Options:
  -h, --help             Show this help.
  -v, --version          Show ${name}'s version and the pi version it runs on.
  --pi-help              Show every option of the pi engine (no network).
  -c, --continue         Continue the most recent session in this directory.
  -r, --resume           Pick a session to resume from ${name}'s history.
  -p, --print            Answer one prompt and exit, without the terminal UI.
${modelLine}
  --thinking <level>     off, minimal, low, medium, high, xhigh, or max.

${_buildIsolatedHelpDetails(name)}

Examples:
  ${name}                                 Start an isolated interactive session.
  ${name} -c                              Continue the latest local session.
  ${name} -p "summarize the open TODOs"   Answer once and exit.
`;
}

/** Builds `--help` text for an ordinary (opt-out) bird. */
function _buildStandardBirdHelp(bird: Readonly<BirdDefinition>): string {
  const { name, displayName, tagline } = bird.brand;
  const modelOptions =
    bird.lockedModel === undefined
      ? '  --model <pattern>      The model to use, for example "anthropic/*opus*".'
      : `  Fixed model: ${bird.lockedModel.provider}/${bird.lockedModel.id}.
                       Model-selection flags are refused.`;
  return `${displayName}: ${tagline}

Usage:
  ${name} [options] [@files...] [messages...]

${displayName} runs on the pi coding agent and accepts every pi option${
    bird.lockedModel === undefined ? "." : " except model-selection flags."
  } The
common ones are below; \`${name} --pi-help\` lists them all (that help says
"pi" where it means ${name}).

Options:
  -h, --help             Show this help.
  -v, --version          Show ${name}'s version and the pi version it runs on.
  --pi-help              Show every option of the pi engine.
  -c, --continue         Continue the most recent session in this directory.
  -r, --resume           Pick a session to resume.
  -p, --print            Answer one prompt and exit, without the terminal UI.
${modelOptions}
  --thinking <level>     off, minimal, low, medium, high, xhigh, or max.

Environment:
  ${buildHomeEnvVarName(name).padEnd(20)} Where ${name} keeps its settings, sessions, logins,
                       and skills (default: ~/.${name}).
  ${`${buildEnvPrefix(name)}<SETTING>`.padEnd(20)} Any pi environment setting, for ${name} only:
                       ${buildEnvPrefix(name)}OFFLINE=1 is pi's PI_OFFLINE=1. PI_*
                       variables are ignored.

${displayName} is an independent agent. Its configuration is never shared
with pi or another bird: change it inside ${name} (/settings, /login) or
in ~/.${name}/agent.

Examples:
  ${name}                                 Start an interactive session.
  ${name} -c                              Pick up where you left off.
  ${name} -p "summarize the open TODOs"   Answer once and exit.
`;
}

/**
 * The bird's `--help`.
 *
 * @param bird The bird.
 * @returns The help text.
 */
export function buildBirdHelp(bird: Readonly<BirdDefinition>): string {
  return bird.isolation !== undefined
    ? _buildIsolatedBirdHelp(bird)
    : _buildStandardBirdHelp(bird);
}

/** Prints the refused model-selection error and returns exit code 1. */
function _reportLockedModelError(bird: Readonly<BirdDefinition>): number {
  const lockedModel = bird.lockedModel;
  Output.error({
    command: bird.brand.name,
    message:
      lockedModel === undefined
        ? "model-selection flags are not accepted"
        : `the model is fixed to ${lockedModel.provider}/${lockedModel.id}`,
    fix: "Remove --model, --provider, and --models to use the fixed model.",
  });
  return 1;
}

/** Runs help, version, engine help, or launch for an isolated bird. */
async function _runIsolatedBird(
  bird: Readonly<IsolatedBirdDefinition>,
  argv: readonly string[],
): Promise<number> {
  let parsed;
  try {
    parsed = parseIsolatedArgs(argv);
  } catch (error: unknown) {
    Output.error({
      command: bird.brand.name,
      message: error instanceof Error ? error.message : String(error),
      fix: `Run \`${bird.brand.name} --help\` to see allowed options.`,
    });
    return 1;
  }
  if (parsed.request === "help") {
    process.stdout.write(buildBirdHelp(bird));
    return 0;
  }
  if (parsed.request === "model-flag") {
    return _reportLockedModelError(bird);
  }
  return _executeIsolatedRequest(bird, parsed.request, parsed.args);
}

/** Checks model readiness and launches an isolated bird session. */
async function _launchIsolatedBird(
  bird: Readonly<IsolatedBirdDefinition>,
  birdHome: string,
  parsedArgs: readonly string[],
): Promise<number> {
  if (bird.lockedModel === undefined) {
    Output.error({
      command: bird.brand.name,
      message: "isolated launch requires a lockedModel configuration.",
      fix: `Configure lockedModel on ${bird.brand.name} and retry.`,
    });
    return 1;
  }
  const readiness = await bird.isolation.checkModel();
  if (!readiness.available) {
    Output.error({
      command: bird.brand.name,
      message: readiness.message,
      fix: readiness.fix,
    });
    return 1;
  }
  Output.progress(
    `Starting ${bird.brand.displayName} in ${_tildify(birdHome)}`,
  );
  return launchPreparedIsolatedPi({
    home: birdHome,
    cwd: process.cwd(),
    env: process.env,
    parsedArgs,
    lockedModel: bird.lockedModel,
    writeModels: bird.isolation.writeModels,
    bird,
  });
}

/** Executes a parsed non-help isolated bird request after argument validation. */
async function _executeIsolatedRequest(
  bird: Readonly<IsolatedBirdDefinition>,
  request: Exclude<BirdRequest, "help" | "model-flag">,
  parsedArgs: readonly string[],
): Promise<number> {
  try {
    if (request === "version") {
      const pi = resolvePiPackage();
      process.stdout.write(
        `${bird.brand.name} ${bird.version} (pi ${pi.version})\n`,
      );
      return 0;
    }
    const birdHome = resolveBirdHome({
      name: bird.brand.name,
      env: process.env,
    });
    if (request === "pi-help") {
      return await runIsolatedEngineHelp({
        home: birdHome,
        cwd: process.cwd(),
        env: process.env,
        bird,
      });
    }
    return await _launchIsolatedBird(bird, birdHome, parsedArgs);
  } catch (error: unknown) {
    Output.error({
      command: bird.brand.name,
      message: error instanceof Error ? error.message : String(error),
      fix: `Check your arguments and ${buildHomeEnvVarName(bird.brand.name)}, then retry.`,
    });
    return 1;
  }
}

/**
 * Runs a bird's command line: help, version, or pi as the bird.
 *
 * @param bird The bird to run.
 * @param argv The arguments after the command name.
 * @returns The exit code.
 */
export async function runBird(
  bird: Readonly<BirdDefinition>,
  argv: readonly string[],
): Promise<number> {
  if (bird.isolation !== undefined) {
    return _runIsolatedBird(bird as Readonly<IsolatedBirdDefinition>, argv);
  }
  const request = parseBirdRequest(argv, bird.lockedModel);
  if (request === "help") {
    process.stdout.write(buildBirdHelp(bird));
    return 0;
  }
  if (request === "model-flag") {
    return _reportLockedModelError(bird);
  }
  try {
    if (request === "version") {
      const pi = resolvePiPackage();
      process.stdout.write(
        `${bird.brand.name} ${bird.version} (pi ${pi.version})\n`,
      );
      return 0;
    }
    return await _launch(bird, request === "pi-help" ? ["--help"] : argv);
  } catch (error: unknown) {
    Output.error({
      command: bird.brand.name,
      message: error instanceof Error ? error.message : String(error),
      fix: "Run pnpm install in the bird's repository, then try again.",
    });
    return 1;
  }
}

/** Prepares the bird's home and runs pi in it. */
async function _launch(
  bird: Readonly<BirdDefinition>,
  userArgs: readonly string[],
): Promise<number> {
  const birdHome = resolveBirdHome({
    name: bird.brand.name,
    env: process.env,
  });
  Output.progress(
    `Starting ${bird.brand.displayName} in ${_tildify(birdHome)}`,
  );
  const { isNewHome } = await prepareBirdHome({
    brand: bird.brand,
    birdHome,
    skillPolicy: bird.skillPolicy,
  });
  if (isNewHome) {
    Output.success(
      `Created ${_tildify(birdHome)}. Run /login inside ${bird.brand.name} to connect a model provider.`,
    );
  }
  return runPi({
    args: buildPiArgs({
      resources: findBirdResources(bird.packageDir, bird.extensionPaths),
      lockedModel: bird.lockedModel,
      userArgs,
    }),
    env: buildPiEnv({ bird, birdHome, env: process.env }),
  });
}

/** `path` with the home directory shown as `~`. */
function _tildify(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
