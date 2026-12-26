/**
 * Operands that must follow a command name, in order. `a|b` lists the names of
 * one subcommand, and `*` matches any operand.
 */
export type OperandPath = string[];

/** Git subcommands that only read. A build refuses every other one. */
export const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "grep",
  "ls-files",
  "ls-tree",
  "rev-parse",
  "rev-list",
  "merge-base",
  "cat-file",
  "describe",
  "shortlog",
]);

/** Clients of code hosts. A build refuses them whatever they are asked. */
export const CODE_HOST_COMMANDS: ReadonlySet<string> = new Set([
  "gh",
  "glab",
  "hub",
]);

/**
 * Matches a program that is a subcommand of Git or Docker, such as `git-push`
 * or `docker-compose`. A name with a dot is a script, such as `git-info.sh`.
 */
export const SUBCOMMAND_PROGRAM_PATTERN = /^(git|docker)-([^.]+)$/;

/** How Docker 29 and its plugins push. `docker builder` is `docker buildx`. */
const _IMAGE_PUSH_PATHS: OperandPath[] = [
  ["push"],
  ["image|manifest|model|plugin|scout", "push"],
  ["agent", "share", "push"],
  ["buildx|builder", "imagetools", "create"],
  ["mcp", "catalog|profile", "push"],
  ["scout", "policy", "publish"],
  ["compose", "push|publish"],
];

const _IMAGE_BUILD_PATHS: OperandPath[] = [
  ["build|bake"],
  ["image", "build"],
  ["buildx|builder", "build|b|bake|f"],
  ["buildx|builder", "dap|debug", "build"],
  ["model", "package"],
  ["compose", "build"],
];

/** Operands with which a tool publishes a package or an image. */
export const PUBLISH_PATHS: ReadonlyMap<string, readonly OperandPath[]> =
  new Map<string, OperandPath[]>([
    // npm and gem accept any unambiguous start of a command name.
    [
      "npm",
      [["pu|pub|publ|publi|publis|publish"], ["stag|stage", "publish|approve"]],
    ],
    ["pnpm", [["publish"], ["recursive|multi|m", "publish"]]],
    [
      "yarn",
      [
        ["publish"],
        ["npm", "publish"],
        ["workspace", "*", "publish"],
        ["workspace", "*", "npm", "publish"],
        ["workspaces", "foreach", "npm", "publish"],
      ],
    ],
    ["bun", [["publish"]]],
    ["cargo", [["publish"]]],
    ["uv", [["publish"]]],
    ["poetry", [["publish"]]],
    ["twine", [["upload"]]],
    ["gem", [["pu|pus|push"]]],
    ["docker", _IMAGE_PUSH_PATHS],
    ["podman", _IMAGE_PUSH_PATHS],
  ]);

/** Operands with which a tool builds an image, which an option may push. */
export const IMAGE_BUILD_PATHS: ReadonlyMap<string, readonly OperandPath[]> =
  new Map<string, OperandPath[]>([
    ["docker", _IMAGE_BUILD_PATHS],
    ["podman", _IMAGE_BUILD_PATHS],
  ]);

/**
 * Operands after which a command names another command that it starts. The
 * parser itself already unwraps `env`, `sudo`, `nice`, and the like.
 */
export const STARTER_PATHS: ReadonlyMap<string, readonly OperandPath[]> =
  new Map<string, OperandPath[]>([
    // An expansion may be empty or a wrapper, as in `$SUDO git push`.
    ["$", [[]]],
    // The parser drops the keywords `time` and `{` only when they come first.
    ["time", [[]]],
    ["{", [[]]],
    ["bun", [["x|run"]]],
    ["bunx", [[]]],
    ["corepack", [[]]],
    ["npm", [["exe|exec|x"]]],
    ["npx", [[]]],
    ["pipx", [["run"]]],
    // pnpm runs a program for a command that it does not know.
    ["pnpm", [[], ["dlx|exec"], ["recursive|multi|m", "exec"]]],
    ["pnpx", [[]]],
    ["poetry", [["run"]]],
    ["uv", [["run"], ["tool", "run"]]],
    ["uvx", [[]]],
    [
      "yarn",
      [
        ["dlx|exec"],
        ["workspace", "*", "exec"],
        ["workspaces", "foreach", "exec"],
      ],
    ],
  ]);

/**
 * How many other commands one command may start, directly or through each
 * other. Real commands stay far below. The limit keeps the check of an endless
 * chain of runners from using up the memory.
 */
export const MAX_STARTED_COMMANDS = 50;

/**
 * How many characters of script arguments and shell input the policy may check
 * in one command, counted again each time a script uses them. Without a limit
 * the work would multiply at every nesting level. This many take about a
 * second, and of the scripts on a Mac only very large ones, such as libtool,
 * need more.
 */
export const MAX_FOLLOWED_CHARACTERS = 2_000_000;

/** Commands that a build refuses in at least one form. */
export const BUILD_GUARDED_COMMANDS: ReadonlySet<string> = new Set([
  "git",
  ...CODE_HOST_COMMANDS,
  ...PUBLISH_PATHS.keys(),
]);

/**
 * Options that take the next word as their value in each tool that has them.
 */
export const SHARED_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "--context",
  "--cwd",
  "--dir",
  "--directory",
  "--extra",
  "-F",
  "--filter",
  "--from",
  "--group",
  "--package",
  "--prefix",
  "--project",
  "--python",
  "--registry",
  "--with",
  "--workspace",
]);

/**
 * Options that never take the next word as their value in a listed tool. Each
 * one is named, because `--no-sync` takes no value but `--no-group` does.
 */
export const SHARED_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set([
  "--",
  "-q",
  "--quiet",
  "-s",
  "--silent",
  "-v",
  "--verbose",
  "-y",
  "--yes",
  "--frozen",
  "--locked",
  "--offline",
  "--no-audit",
  "--no-cache",
  "--no-dev",
  "--no-fund",
  "--no-install",
  "--no-progress",
  "--no-sync",
]);

const _UV_BOOLEAN_OPTIONS = new Set([
  "--active",
  "--all-extras",
  "--all-groups",
  "--all-packages",
  "--dev",
  "--exact",
  "--isolated",
  "-m",
  "--managed-python",
  "--module",
  "-n",
  "--no-build",
  "--no-config",
  "--no-default-groups",
  "--no-editable",
  "--no-env-file",
  "--no-index",
  "--no-project",
  "--no-sources",
  "--only-dev",
  "--refresh",
  "--reinstall",
  "--script",
  "-U",
  "--upgrade",
]);

const _NPM_BOOLEAN_OPTIONS = new Set([
  "-f",
  "--force",
  "--foreground-scripts",
  "-g",
  "--global",
  "--if-present",
  "--ignore-scripts",
  "--include-workspace-root",
  "--json",
  "--legacy-peer-deps",
  "--no",
  "--prefer-offline",
  "--prefer-online",
  "--workspaces",
  "--ws",
  "-ws",
]);

const _PNPM_BOOLEAN_OPTIONS = new Set([
  "--aggregate-output",
  "--if-present",
  "--no-bail",
  "--no-sort",
  "--parallel",
  "-r",
  "--recursive",
  "--report-summary",
  "--reporter-hide-prefix",
  "--stream",
  "--use-stderr",
  "-w",
  "--workspace-root",
]);

const _BUN_BOOLEAN_OPTIONS = new Set([
  "-b",
  "--bun",
  "--hot",
  "--if-present",
  "--smol",
  "--watch",
]);

/**
 * Common options that never take the next word as their value in one tool, but
 * may in another: `-m` names a module in uv and a message in npm. An option
 * that is missing here can only cause a needless refusal.
 */
export const TOOL_BOOLEAN_OPTIONS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  ["bun", _BUN_BOOLEAN_OPTIONS],
  ["bunx", _BUN_BOOLEAN_OPTIONS],
  ["npm", _NPM_BOOLEAN_OPTIONS],
  ["npx", _NPM_BOOLEAN_OPTIONS],
  ["pnpm", _PNPM_BOOLEAN_OPTIONS],
  ["uv", _UV_BOOLEAN_OPTIONS],
  ["uvx", _UV_BOOLEAN_OPTIONS],
]);
