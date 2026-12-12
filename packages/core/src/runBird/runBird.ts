import { homedir } from "node:os";
import { prepareBirdHome } from "../home/home.ts";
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

/**
 * The bird's `--help`.
 *
 * @param bird The bird.
 * @returns The help text.
 */
export function buildBirdHelp(bird: Readonly<BirdDefinition>): string {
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
  const request = parseBirdRequest(argv, bird.lockedModel);
  if (request === "help") {
    process.stdout.write(buildBirdHelp(bird));
    return 0;
  }
  if (request === "model-flag") {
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
