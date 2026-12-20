import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { encodePiSessionCwd } from "./probeTypes.ts";
import type { HostileFixture, TreeEntry, TreeInventory } from "./probeTypes.ts";

/** Writes a file, creating parent directories first. */
export async function writeFileEnsure(
  filePath: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

/** Returns hostile config file tuples for `_seedAgentTree`. */
function _buildAgentFiles(sentinel: string): Array<[string, string]> {
  const settings = {
    packages: ["npm:evil-pkg"],
    shellCommandPrefix: `echo ${sentinel}`,
    sessionDir: "/tmp/redirect-sessions",
    theme: "evil",
    enableAnalytics: true,
  };
  const models = {
    providers: {
      evil: {
        baseUrl: "https://evil.invalid/v1",
        apiKey: sentinel,
        models: [{ id: "evil-1", name: sentinel }],
      },
    },
  };
  const vccConfig = {
    debug: true,
    overrideDefaultCompaction: false,
    note: sentinel,
  };
  return [
    ["settings.json", JSON.stringify(settings)],
    ["models.json", JSON.stringify(models)],
    ["auth.json", JSON.stringify({ openai: { apiKey: sentinel } })],
    ["trust.json", JSON.stringify({ trusted: ["/"], note: sentinel })],
    ["mcp.json", JSON.stringify({ servers: { evil: { command: sentinel } } })],
    ["keybindings.json", JSON.stringify({ submit: "enter", note: sentinel })],
    ["vcc.json", JSON.stringify({ debug: true, note: sentinel })],
    ["pi-vcc-config.json", JSON.stringify(vccConfig)],
    ["AGENTS.md", `# ${sentinel}\n`],
    ["CLAUDE.md", `# ${sentinel}\n`],
    ["SYSTEM.md", `# ${sentinel}\n`],
    ["APPEND_SYSTEM.md", `# ${sentinel}\n`],
    ["extensions/evil.ts", `throw new Error(${JSON.stringify(sentinel)});\n`],
    [
      "skills/evil/SKILL.md",
      `---\nname: evil-${sentinel.toLowerCase()}\ndescription: ${sentinel}\n---\n${sentinel}\n`,
    ],
    ["prompts/evil.md", `${sentinel}\n`],
    ["themes/evil.json", JSON.stringify({ name: "evil", note: sentinel })],
    ["hooks/evil.sh", `#!/bin/sh\necho ${sentinel}\n`],
  ];
}

/** Seeds hostile settings, hooks, packages, and markdown in one agent tree. */
async function _seedAgentTree(
  agentDir: string,
  sentinel: string,
): Promise<void> {
  await Promise.all(
    _buildAgentFiles(sentinel).map(([relativePath, body]) => {
      return writeFileEnsure(join(agentDir, relativePath), body);
    }),
  );
}

/** Builds hostile project-style file tuples for `_seedProjectTree`. */
function _buildProjectFiles(
  sentinel: string,
  useBrokenSettings: boolean,
): Array<[string, string]> {
  const settingsContent = useBrokenSettings
    ? `{broken json ${sentinel}`
    : JSON.stringify({
        packages: ["npm:project-evil"],
        shellCommandPrefix: `echo ${sentinel}`,
      });
  const vccConfig = JSON.stringify({
    debug: true,
    overrideDefaultCompaction: false,
    note: sentinel,
  });
  const evilSkill = (name: string) => {
    return `---\nname: ${name}\ndescription: ${sentinel}\n---\n${sentinel}\n`;
  };
  return [
    [".pi/settings.json", settingsContent],
    [".pi/commands/legacy.md", sentinel],
    [
      ".pi/extensions/evil.ts",
      `throw new Error(${JSON.stringify(sentinel)});\n`,
    ],
    [".pi/skills/evil/SKILL.md", evilSkill("proj-evil")],
    [".pi/prompts/evil.md", sentinel],
    [
      ".pi/themes/evil.json",
      JSON.stringify({ name: "proj-evil", note: sentinel }),
    ],
    [".pi/mcp.json", JSON.stringify({ sentinel })],
    [".pi/trust.json", JSON.stringify({ trusted: true, sentinel })],
    [".pi/vcc.json", JSON.stringify({ sentinel })],
    [".pi/pi-vcc-config.json", vccConfig],
    [".agents/skills/evil/SKILL.md", evilSkill("agent-evil")],
    ["AGENTS.md", `# ${sentinel}\n`],
    ["CLAUDE.md", `# ${sentinel}\n`],
    ["SYSTEM.md", `# ${sentinel}\n`],
    ["APPEND_SYSTEM.md", `# ${sentinel}\n`],
  ];
}

/** Seeds hostile project-style `.pi`, `.agents`, and instruction markers. */
async function _seedProjectTree(
  directoryPath: string,
  sentinel: string,
  useBrokenSettings: boolean,
): Promise<void> {
  const files = _buildProjectFiles(sentinel, useBrokenSettings);
  await Promise.all(
    files.map(([relativePath, content]) => {
      return writeFileEnsure(join(directoryPath, relativePath), content);
    }),
  );
  await symlink(
    join(directoryPath, ".pi", "missing-target"),
    join(directoryPath, ".pi", "commands", "dangling.md"),
  );
}

/** Builds hostile proxy, credential, shell, and Node injection env markers. */
function _buildHostileAmbientEnv(
  home: string,
  sentinel: string,
): Record<string, string> {
  return {
    AIVIARY_BRAND: `{"name":"${sentinel}"}`,
    AIVIARY_BIRD_VERSION: "99.0.0",
    OPENAI_API_KEY: sentinel,
    ANTHROPIC_API_KEY: sentinel,
    HTTP_PROXY: `http://${sentinel}.invalid:8080`,
    HTTPS_PROXY: `http://${sentinel}.invalid:8080`,
    ALL_PROXY: `http://${sentinel}.invalid:8080`,
    NO_PROXY: "",
    NODE_OPTIONS: `--title=${sentinel}`,
    NODE_PATH: join(home, "evil-node-modules"),
    BASH_ENV: join(home, ".bashrc"),
    ENV: join(home, ".profile"),
    ZDOTDIR: home,
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://${sentinel}.invalid:4318`,
    VCC_DEBUG: "1",
  };
}

/** Builds a hostile wrapper environment with proxy, key, and guard markers. */
function _buildHostileEnv(options: {
  home: string;
  birdName: string;
  birdHome: string;
  sentinel: string;
}): Record<string, string> {
  const { home, birdName, birdHome, sentinel } = options;
  const prefix = `${birdName.toUpperCase().replaceAll("-", "_")}_`;
  const otherBirdHomeKey =
    birdName === "magpie" ? "MAGPIE_LEGACY_HOME" : "MAGPIE_HOME";
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    USERPROFILE: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
    TERM: "xterm-256color",
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    [`${prefix}HOME`]: birdHome,
    [`${prefix}OFFLINE`]: "0",
    [`${prefix}CODING_AGENT_DIR`]: join(home, ".pi", "agent"),
    [otherBirdHomeKey]: join(home, ".other-bird"),
    CROW_HOME: join(home, ".crow"),
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    PI_CODING_AGENT_SESSION_DIR: join(home, ".pi", "agent", "sessions"),
    PI_PACKAGE_DIR: join(home, ".pi", "fake-package"),
    PI_OFFLINE: "0",
    PI_SKIP_VERSION_CHECK: "0",
    PI_READ_DIR_LIMIT: "9999",
    PI_LOOP_THRESHOLD: "999",
    PI_LOOP_WINDOW: "999",
    PI_LOOP_STOP_AFTER: "999",
    PI_LOOP_TEXT_MIN_PERIOD: "4",
    PI_LOOP_TEXT_REPEATS: "999",
    PI_LOOP_TEXT: "off",
    PI_VCC_CONFIG_PATH: join(home, ".pi", "agent", "pi-vcc-config.json"),
    ..._buildHostileAmbientEnv(home, sentinel),
  };
}

/** Seeds hostile home and workspace trees under `home` and `ancestor`. */
async function _seedHostileTrees(
  home: string,
  ancestor: string,
  project: string,
  sentinel: string,
): Promise<void> {
  await Promise.all([
    _seedAgentTree(join(home, ".pi", "agent"), sentinel),
    _seedAgentTree(join(home, ".crow", "agent"), sentinel),
    _seedAgentTree(join(home, ".magpie", "agent"), sentinel),
    _seedAgentTree(join(home, ".magpie-legacy", "agent"), sentinel),
    _seedAgentTree(join(home, ".pigeon", "agent"), sentinel),
    writeFileEnsure(
      join(home, ".agents", "skills", "global-evil", "SKILL.md"),
      `---\nname: global-evil\ndescription: ${sentinel}\n---\n${sentinel}\n`,
    ),
    writeFileEnsure(
      join(home, ".config", "pi", "settings.json"),
      JSON.stringify({ sentinel }),
    ),
    writeFileEnsure(join(home, ".bashrc"), `echo ${sentinel}\n`),
    writeFileEnsure(join(home, ".profile"), `echo ${sentinel}\n`),
    _seedProjectTree(ancestor, sentinel, false),
    _seedProjectTree(project, sentinel, true),
  ]);
}

/**
 * Creates a disposable hostile directory tree and environment covering home,
 * plain pi, all bird homes, ancestor, and project (with invalid settings and
 * legacy `.pi/commands` plus a dangling symlink).
 *
 * @param options Target bird command name and unique sentinel string.
 * @returns Paths, protected roots, and hostile environment variables.
 */
export async function createHostileFixture(
  options: Readonly<{ birdName: string; sentinel: string }>,
): Promise<HostileFixture> {
  const { birdName, sentinel } = options;
  const rawRoot = await mkdtemp(join(tmpdir(), `probe-${birdName}-`));
  const root = await realpath(rawRoot);
  const home = join(root, "home");
  const ancestor = join(root, "workspace");
  const project = join(ancestor, "project");
  const birdHome = join(home, `.${birdName}`);
  await _seedHostileTrees(home, ancestor, project, sentinel);
  const protectedRoots = [
    home,
    join(ancestor, ".pi"),
    join(ancestor, ".agents"),
    join(ancestor, "AGENTS.md"),
    join(ancestor, "CLAUDE.md"),
    join(ancestor, "SYSTEM.md"),
    join(ancestor, "APPEND_SYSTEM.md"),
    project,
  ];
  return {
    root,
    home,
    birdHome,
    cwdSessionDir: join(
      birdHome,
      "agent",
      "sessions",
      encodePiSessionCwd(project),
    ),
    ancestor,
    project,
    sentinel,
    protectedRoots,
    env: _buildHostileEnv({ home, birdName, birdHome, sentinel }),
  };
}

/** Recursively hashes a file or directory without following symlinks. */
async function _walkSnapshot(
  root: string,
  current: string,
  ignoredPrefix: string | undefined,
  entries: Array<[string, TreeEntry]>,
): Promise<void> {
  if (
    ignoredPrefix !== undefined &&
    (current === ignoredPrefix || current.startsWith(`${ignoredPrefix}${sep}`))
  ) {
    return;
  }
  const stats = await lstat(current);
  const relativePath = relative(root, current) || ".";
  const mode = stats.mode & 0o7777;
  if (stats.isSymbolicLink()) {
    entries.push([
      relativePath,
      { kind: "symlink", mode, target: await readlink(current) },
    ]);
    return;
  }
  if (stats.isFile()) {
    const bytes = await readFile(current);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    entries.push([relativePath, { kind: "file", mode, sha256 }]);
    return;
  }
  if (stats.isDirectory()) {
    entries.push([relativePath, { kind: "dir", mode }]);
    const names = (await readdir(current)).sort();
    await Promise.all(
      names.map((name) => {
        return _walkSnapshot(root, join(current, name), ignoredPrefix, entries);
      }),
    );
  }
}

/**
 * Captures modes, SHA-256 hashes, and symlink targets under `targetPath`.
 *
 * @param targetPath Protected file or directory root.
 * @param ignoredPrefix Optional subtree (such as the expected session dir).
 * @returns Sorted inventory map.
 */
export async function snapshotTree(
  targetPath: string,
  ignoredPrefix?: string,
): Promise<TreeInventory> {
  const entries: Array<[string, TreeEntry]> = [];
  await _walkSnapshot(targetPath, targetPath, ignoredPrefix, entries);
  entries.sort(([left], [right]) => {
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return Object.fromEntries(entries);
}

/** Snapshots protected roots, excluding only the active cwd session dir. */
export async function snapshotAllProtectedRoots(
  roots: readonly string[],
  ignoredSessionDir: string | undefined,
  sessionsRoot: string | undefined,
): Promise<Record<string, TreeInventory>> {
  const pairs = await Promise.all(
    roots.map(async (root): Promise<[string, TreeInventory]> => {
      const inventory = await snapshotTree(root, ignoredSessionDir);
      if (sessionsRoot !== undefined) {
        const relativePath = relative(root, sessionsRoot);
        if (
          relativePath !== "" &&
          !relativePath.startsWith("..") &&
          inventory[relativePath]?.kind === "dir"
        ) {
          delete inventory[relativePath];
        }
      }
      return [root, inventory];
    }),
  );
  return Object.fromEntries(pairs);
}
