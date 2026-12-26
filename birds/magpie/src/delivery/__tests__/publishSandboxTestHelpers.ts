import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, isAbsolute, join, sep } from "node:path";
import { runCheckpointGit } from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { findCommandPath } from "../handoff/findCommandPath.ts";

/** One pull request that the stub `gh` opened. */
export type StubPullRequest = {
  url: string;
  head: string;
  base: string;
  repository: string;
  title: string;
  body: string;
  isDraft: boolean;
};

/**
 * How the stub `gh` misbehaves. `lose-answer` opens the pull request and then
 * fails, and the `interrupt` modes send SIGINT to Magpie while `gh` runs.
 */
export type StubGhMode =
  | "normal"
  | "fail-list"
  | "fail-create"
  | "lose-answer"
  | "interrupt-list"
  | "interrupt-create";

/** A place where publishing can reach nothing but this computer. */
export type PublishSandbox = {
  /** Variables of every run. `PATH` holds the stub `gh`, and no other. */
  env: Readonly<Record<string, string>>;
  /** Local repository that receives every push to `acme/demo` on GitHub. */
  bareDirectory: string;
  /**
   * Throws unless `env` runs the stub as `gh` and every push of the project
   * stays on this computer. It runs before every command.
   */
  assertIsolated: (
    env: Readonly<Record<string, string | undefined>>,
  ) => Promise<void>;
  setGhMode: (mode: StubGhMode) => Promise<void>;
  /** Returns the arguments of every call of `gh`. */
  readGhLog: () => Promise<string[][]>;
  readPullRequests: () => Promise<StubPullRequest[]>;
  writePullRequests: (
    pullRequests: readonly StubPullRequest[],
  ) => Promise<void>;
  /** Returns the arguments of every Git command that publishing ran. */
  readGitCommands: () => Promise<string[][]>;
  /** Forgets every call, pull request, and pushed branch. */
  reset: () => Promise<void>;
};

const _GITHUB_ADDRESS_PREFIXES = [
  "https://github.com/",
  "git@github.com:",
  "ssh://git@github.com/",
];

/** What the stub does after it knows its folders. */
const _STUB_GH_BODY = `const args = process.argv.slice(2);
const read = (name, fallback) => {
  const path = folder + "/" + name;
  return fs.existsSync(path) ? fs.readFileSync(path, "utf8") : fallback;
};
const get = (name) => args[args.indexOf(name) + 1];
const fail = (message) => {
  process.stderr.write(message + "\\n");
  process.exit(1);
};
const readHead = (branch) => {
  try {
    const ref = "refs/heads/" + branch;
    const options = {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "ignore"],
    };
    const gitArgs = ["--git-dir", bareDirectory, "rev-parse", "--verify", ref];
    return execFileSync(git, gitArgs, options).trim();
  } catch {
    return undefined;
  }
};
fs.appendFileSync(folder + "/log.jsonl", JSON.stringify(args) + "\\n");
const mode = read("mode", "normal");
const action = args[0] === "pr" ? args[1] : undefined;
if (mode === "interrupt-" + action) {
  process.kill(process.ppid, "SIGINT");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
}
const pulls = JSON.parse(read("pulls.json", "[]"));
if (action === "list" && mode !== "fail-list") {
  const open = pulls.filter((pull) => pull.head === get("--head"));
  process.stdout.write(JSON.stringify(open.map((pull) => ({
    url: pull.url,
    baseRefName: pull.base,
    headRefOid: readHead(pull.head) ?? "",
  }))) + "\\n");
} else if (action === "create" && mode !== "fail-create") {
  const head = get("--head");
  if (readHead(head) === undefined) {
    fail("pull request create failed: Head sha can't be blank");
  }
  if (pulls.some((pull) => pull.head === head && pull.base === get("--base"))) {
    fail("a pull request for branch " + head + " already exists");
  }
  const url = "https://github.com/acme/demo/pull/" + (pulls.length + 1);
  pulls.push({
    url,
    head,
    base: get("--base"),
    repository: get("--repo"),
    title: get("--title"),
    body: fs.readFileSync(get("--body-file"), "utf8"),
    isDraft: args.includes("--draft"),
  });
  fs.writeFileSync(folder + "/pulls.json", JSON.stringify(pulls));
  if (mode === "lose-answer") {
    fail("connection reset by peer");
  }
  process.stdout.write(url + "\\n");
} else {
  fail("the stub gh refuses: " + args.join(" "));
}
`;

/**
 * Builds the source of a `gh` that knows `pr list` and `pr create`.
 *
 * Its GitHub is the bare repository and a JSON file, so a pull request needs a
 * branch that was really pushed.
 */
function _buildStubGhSource(
  options: Readonly<{ folder: string; bareDirectory: string; git: string }>,
): string {
  return `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { folder, bareDirectory, git } = ${JSON.stringify(options)};
${_STUB_GH_BODY}`;
}

/** Reads lines of JSON, or nothing if the file does not exist. */
async function _readJsonLines(path: string): Promise<unknown[]> {
  const text = await readFile(path, "utf8").catch(() => {
    return "";
  });
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      return JSON.parse(line);
    });
}

/** Refuses a `PATH` on which anything but the stub is called `gh`. */
async function _assertOnlyStubGh(
  options: Readonly<{
    searchPath: string | undefined;
    stubPath: string;
    source: string;
  }>,
): Promise<void> {
  const { searchPath = "", stubPath, source } = options;
  const folders = searchPath.split(delimiter);
  const ghPaths = await Promise.all(
    folders.map((folder) => {
      return findCommandPath({ command: "gh", searchPath: folder });
    }),
  );
  const foundPaths = ghPaths.filter((path) => {
    return path !== undefined;
  });
  const isStubAlone = foundPaths.length === 1 && foundPaths[0] === stubPath;
  if (
    !folders.every(isAbsolute) ||
    !isStubAlone ||
    (await readFile(stubPath, "utf8")) !== source
  ) {
    throw new Error(
      `A test would not run the stub gh, but: ${foundPaths.join(", ") || "none"}`,
    );
  }
}

/** Refuses a project with a remote whose pushes could leave this computer. */
async function _assertLocalPushes(project: string): Promise<void> {
  const git = (...args: string[]): Promise<string> => {
    return runCheckpointGit({ repositoryDirectory: project, args });
  };
  const remotes = (await git("remote")).split("\n").filter(Boolean);
  const answers = await Promise.all(
    remotes.map((remote) => {
      return git("remote", "get-url", "--push", "--all", remote);
    }),
  );
  const outsideAddress = answers
    .flatMap((answer) => {
      return answer.split("\n");
    })
    .find((address) => {
      return !address.startsWith(sep);
    });
  if (outsideAddress !== undefined) {
    throw new Error(`A test could push to ${outsideAddress}`);
  }
}

/** Creates the private folder that is first on `PATH`. */
async function _createPrivateBin(
  options: Readonly<{ root: string; source: string; git: string }>,
): Promise<{ folder: string; stubPath: string }> {
  const { root, source, git } = options;
  const folder = join(root, "private-bin");
  const stubPath = join(folder, "gh");
  await mkdir(folder);
  await writeFile(stubPath, source);
  await chmod(stubPath, 0o755);
  await symlink(git, join(folder, "git"));
  await symlink(process.execPath, join(folder, "node"));
  return { folder, stubPath };
}

/** Finds the real Git, so that a link to it works on a private `PATH`. */
async function _findGit(): Promise<string> {
  const path = await findCommandPath({
    command: "git",
    searchPath: process.env["PATH"],
  });
  if (path === undefined) {
    throw new Error("These tests need git on PATH.");
  }
  return realpath(path);
}

/** Creates the empty repository that receives the pushes. */
async function _createBareRepository(bareDirectory: string): Promise<void> {
  await mkdir(bareDirectory, { recursive: true });
  await runCheckpointGit({
    repositoryDirectory: bareDirectory,
    args: ["init", "--quiet", "--bare"],
  });
}

/**
 * Creates the bare repository, and sends every push for GitHub to its folder.
 */
async function _redirectPushes(
  options: Readonly<{ root: string; project: string; isGitRepo: boolean }>,
): Promise<string> {
  const { root, project, isGitRepo } = options;
  const remotesFolder = join(root, "remotes");
  const bareDirectory = join(remotesFolder, "acme", "demo.git");
  await _createBareRepository(bareDirectory);
  const settings = [
    ..._GITHUB_ADDRESS_PREFIXES.map((prefix) => {
      return [`url.${remotesFolder}/.pushInsteadOf`, prefix];
    }),
    ["user.name", "Magpie Test"],
    ["user.email", "magpie-test@example.invalid"],
  ];
  for (const [name = "", value = ""] of isGitRepo ? settings : []) {
    await runCheckpointGit({
      repositoryDirectory: project,
      args: ["config", "--add", name, value],
    });
  }
  return bareDirectory;
}

/** Creates the reads of what the stub and Git recorded. */
function _createLogReaders(
  options: Readonly<{ stateFolder: string; tracePath: string }>,
): Pick<
  PublishSandbox,
  "readGhLog" | "readPullRequests" | "writePullRequests" | "readGitCommands"
> {
  const { stateFolder, tracePath } = options;
  const pullsPath = join(stateFolder, "pulls.json");
  return {
    readGhLog: async () => {
      const rows = await _readJsonLines(join(stateFolder, "log.jsonl"));
      return rows as string[][];
    },
    readPullRequests: async () => {
      const [pullRequests] = await _readJsonLines(pullsPath);
      return (pullRequests ?? []) as StubPullRequest[];
    },
    writePullRequests: (pullRequests) => {
      return writeFile(pullsPath, `${JSON.stringify(pullRequests)}\n`);
    },
    readGitCommands: async () => {
      const events = (await _readJsonLines(tracePath)) as Array<{
        event: string;
        sid: string;
        argv?: string[];
      }>;
      return events.flatMap(({ event, sid, argv = [] }) => {
        // The commands that Git starts itself have a longer session ID.
        return event === "start" && !sid.includes("/") ? [argv.slice(1)] : [];
      });
    },
  };
}

/**
 * Creates a place in which a project can be published without any network.
 *
 * Three things have to fail before a test could reach GitHub: the private
 * `PATH`, the redirected pushes, and `GIT_ALLOW_PROTOCOL`, with which Git
 * refuses everything but local paths.
 */
export async function createPublishSandbox(
  options: Readonly<{ root: string; project: string; isGitRepo: boolean }>,
): Promise<PublishSandbox> {
  const { root, project, isGitRepo } = options;
  const stateFolder = join(root, "gh-state");
  const tracePath = join(root, "git-trace.jsonl");
  await mkdir(stateFolder);
  const git = await _findGit();
  const bareDirectory = await _redirectPushes(options);
  const stubOptions = { folder: stateFolder, bareDirectory, git };
  const source = _buildStubGhSource(stubOptions);
  const { folder, stubPath } = await _createPrivateBin({ root, source, git });
  const env = {
    PATH: [folder, "/usr/bin", "/bin"].join(delimiter),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TRACE2_EVENT: tracePath,
  };
  return {
    env,
    bareDirectory,
    assertIsolated: async (runEnv) => {
      await _assertOnlyStubGh({ searchPath: runEnv["PATH"], stubPath, source });
      if (runEnv["GIT_ALLOW_PROTOCOL"] !== "file") {
        throw new Error("A test could use a Git transport of the network.");
      }
      if (isGitRepo) {
        await _assertLocalPushes(project);
      }
    },
    setGhMode: (mode) => {
      return writeFile(join(stateFolder, "mode"), mode);
    },
    ..._createLogReaders({ stateFolder, tracePath }),
    reset: async () => {
      await rm(stateFolder, { recursive: true });
      await mkdir(stateFolder);
      await rm(tracePath, { force: true });
      await rm(bareDirectory, { recursive: true });
      await _createBareRepository(bareDirectory);
    },
  };
}
