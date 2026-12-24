/** Operands that must follow a command name, in order. `*` matches any one. */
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

/** npm accepts any unambiguous start of a command name. */
const _NPM_PUBLISH_NAMES = ["pu", "pub", "publ", "publi", "publis", "publish"];

/** `docker compose` is also the program `docker-compose`. */
const _COMPOSE_PUBLISH_PATHS: OperandPath[] = [["push"], ["publish"]];

const _COMPOSE_BUILD_PATHS: OperandPath[] = [["build"]];

const _IMAGE_PUSH_PATHS: OperandPath[] = [
  ["push"],
  ["image", "push"],
  ["manifest", "push"],
  ["model", "push"],
  ["plugin", "push"],
  ["scout", "push"],
  ["buildx", "imagetools", "create"],
  ..._COMPOSE_PUBLISH_PATHS.map((path) => {
    return ["compose", ...path];
  }),
];

const _IMAGE_BUILD_PATHS: OperandPath[] = [
  ["build"],
  ["bake"],
  ["image", "build"],
  ["builder", "build"],
  ["buildx", "build"],
  ["buildx", "b"],
  ["buildx", "bake"],
  ..._COMPOSE_BUILD_PATHS.map((path) => {
    return ["compose", ...path];
  }),
];

/** Operands with which a tool publishes a package or an image. */
export const PUBLISH_PATHS: ReadonlyMap<string, readonly OperandPath[]> =
  new Map<string, OperandPath[]>([
    [
      "npm",
      [
        ..._NPM_PUBLISH_NAMES.map((name) => {
          return [name];
        }),
        ["stage", "publish"],
        ["stage", "approve"],
      ],
    ],
    ["pnpm", [["publish"], ["recursive", "publish"]]],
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
    ["gem", [["push"]]],
    ["docker", _IMAGE_PUSH_PATHS],
    ["docker-compose", _COMPOSE_PUBLISH_PATHS],
    ["podman", _IMAGE_PUSH_PATHS],
  ]);

/** Operands with which a tool builds an image, which an option may push. */
export const IMAGE_BUILD_PATHS: ReadonlyMap<string, readonly OperandPath[]> =
  new Map<string, OperandPath[]>([
    ["docker", _IMAGE_BUILD_PATHS],
    ["docker-compose", _COMPOSE_BUILD_PATHS],
    ["podman", _IMAGE_BUILD_PATHS],
  ]);

/**
 * Operands after which a command names another command that it starts. The
 * parser itself already unwraps `env`, `sudo`, `nice`, and the like.
 */
export const STARTER_PATHS: ReadonlyMap<string, readonly OperandPath[]> =
  new Map<string, OperandPath[]>([
    // The parser drops the keywords `time` and `{` only when they come first,
    // so `time -p <command>` arrives here as `-p <command>`.
    ["time", [[]]],
    ["-p", [[]]],
    ["function", [["*"]]],
    ["{", [[]]],
    ["bun", [["x"]]],
    ["bunx", [[]]],
    ["corepack", [[]]],
    ["npm", [["exec"], ["x"]]],
    ["npx", [[]]],
    ["pipx", [["run"]]],
    ["pnpm", [["dlx"], ["exec"], ["recursive", "exec"]]],
    ["pnpx", [[]]],
    ["poetry", [["run"]]],
    ["uv", [["run"], ["tool", "run"]]],
    ["uvx", [[]]],
    [
      "yarn",
      [
        ["dlx"],
        ["exec"],
        ["workspace", "*", "exec"],
        ["workspaces", "foreach", "exec"],
      ],
    ],
  ]);

/** Commands that a build refuses in at least one form. */
export const BUILD_GUARDED_COMMANDS: ReadonlySet<string> = new Set([
  "git",
  ...CODE_HOST_COMMANDS,
  ...PUBLISH_PATHS.keys(),
]);
