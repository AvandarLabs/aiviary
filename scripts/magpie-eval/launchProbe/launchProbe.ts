import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const OBSERVE_HREF = pathToFileURL(
  join(dirname(new URL(import.meta.url).pathname), "observe.mjs"),
).href;

const STAT_OPS = new Set([
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "access",
  "accessSync",
  "existsSync",
]);

const CONFIG_DIR_PATTERN = /^\.pi-isolated-[0-9a-f]{32}$/;

/** Observed filesystem event captured from the wrapper or child process. */
export type FsEvent = {
  kind: "read" | "write";
  op: string;
  path: string;
  isLock: boolean;
  pid: number;
  role: "wrapper" | "child";
};

/** Observed child-process spawn event with original caller-supplied argv/env. */
export type SpawnEvent = {
  kind: "spawn";
  op: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  pid: number;
  role: "wrapper" | "child";
};

/** Observed network or fetch attempt (allowed to fake server or blocked). */
export type ConnectionEvent = {
  kind: "connection";
  op: string;
  url: string;
  target: string;
  blocked: boolean;
  redirectedToFake: boolean;
  pid: number;
  role: "wrapper" | "child";
};

/** Captured HTTP request delivered to the loopback fake Ollama server. */
export type CapturedRequest = {
  method: string;
  url: string;
  rawBody: string;
  body: unknown;
};

/** Integrity snapshot of a single filesystem entry (symlink-safe). */
export type TreeEntry =
  | { kind: "dir"; mode: number }
  | { kind: "file"; mode: number; sha256: string }
  | { kind: "symlink"; mode: number; target: string };

/** Sorted map of relative path to snapshot entry for a protected root. */
export type TreeInventory = Record<string, TreeEntry>;

/** Options for probing a launch with the test-only Node preload observer. */
export type ProbeLaunchOptions = {
  entry: string;
  args: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  input?: string;
  pty?: boolean;
  signal?: NodeJS.Signals;
  signalAfterMs?: number;
  protectedRoots?: readonly string[];
  birdHome?: string;
  home?: string;
  allowedPaths?: readonly string[];
  fakeOllama?: boolean;
  fakeChatReply?: string;
  fakeModelAvailable?: boolean;
  rpcCommands?: readonly string[];
  closeStdinImmediately?: boolean;
  timeoutMs?: number;
};

/** In-memory telemetry and integrity report returned by `probeLaunch`. */
export type Probe = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  reads: FsEvent[];
  writes: FsEvent[];
  locks: FsEvent[];
  spawns: SpawnEvent[];
  connections: ConnectionEvent[];
  blockedConnections: ConnectionEvent[];
  protectedOperations: FsEvent[];
  wrapperArgv: string[];
  childArgv: string[];
  childEnv: Record<string, string>;
  promptSections: string[];
  tools: string[];
  requests: CapturedRequest[];
  wireText: string;
  before: Record<string, TreeInventory>;
  after: Record<string, TreeInventory>;
  rpcResponses: Array<Record<string, unknown>>;
};

/** Seeded hostile workspace used to exercise ambient isolation end to end. */
export type HostileFixture = {
  root: string;
  home: string;
  birdHome: string;
  cwdSessionDir: string;
  ancestor: string;
  project: string;
  sentinel: string;
  protectedRoots: string[];
  env: Record<string, string>;
};

type FakeOllamaServer = {
  port: number;
  requests: CapturedRequest[];
  close: () => Promise<void>;
};

type FilterContext = {
  protectedPrefixes: readonly string[];
  allowedPrefixes: readonly string[];
  birdHomePrefixes: readonly string[];
  homePrefixes: readonly string[];
  sessionDirPrefixes: readonly string[];
  cwdPrefixes: readonly string[];
  allowCwdGitStat: boolean;
};

/** Encodes `cwd` using pi 1.8.0's session directory naming convention. */
export function encodePiSessionCwd(cwd: string): string {
  const resolved = resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** Returns canonical and raw forms of `targetPath` when resolvable. */
async function _expandPathVariants(targetPath: string): Promise<string[]> {
  const raw = resolve(targetPath);
  const variants = new Set<string>([raw]);
  try {
    variants.add(await realpath(raw));
  } catch {
    try {
      const realParent = await realpath(dirname(raw));
      variants.add(join(realParent, basename(raw)));
    } catch {
      // Keep raw resolved path for nonexistent trees.
    }
  }
  return Array.from(variants);
}

/** Expands a list of paths into deduplicated raw and canonical variants. */
async function _expandMany(paths: readonly string[]): Promise<string[]> {
  const nested = await Promise.all(paths.map(_expandPathVariants));
  return Array.from(new Set(nested.flat()));
}

/** Writes a file, creating parent directories first. */
async function _writeFileEnsure(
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
  const vccCfg = {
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
    ["pi-vcc-config.json", JSON.stringify(vccCfg)],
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

/** Seeds hostile settings, hooks, packages, and markdown inside one agent tree. */
async function _seedAgentTree(
  agentDir: string,
  sentinel: string,
): Promise<void> {
  await Promise.all(
    _buildAgentFiles(sentinel).map(([rel, body]) => {
      return _writeFileEnsure(join(agentDir, rel), body);
    }),
  );
}

/** Seeds hostile project-style `.pi`, `.agents`, and instruction markers. */
async function _seedProjectTree(
  dir: string,
  sentinel: string,
  useBrokenSettings: boolean,
): Promise<void> {
  const settingsContent = useBrokenSettings
    ? `{broken json ${sentinel}`
    : JSON.stringify({
        packages: ["npm:project-evil"],
        shellCommandPrefix: `echo ${sentinel}`,
      });
  await Promise.all([
    _writeFileEnsure(join(dir, ".pi", "settings.json"), settingsContent),
    _writeFileEnsure(join(dir, ".pi", "commands", "legacy.md"), `${sentinel}`),
    _writeFileEnsure(
      join(dir, ".pi", "extensions", "evil.ts"),
      `throw new Error(${JSON.stringify(sentinel)});\n`,
    ),
    _writeFileEnsure(
      join(dir, ".pi", "skills", "evil", "SKILL.md"),
      `---\nname: proj-evil\ndescription: ${sentinel}\n---\n${sentinel}\n`,
    ),
    _writeFileEnsure(join(dir, ".pi", "prompts", "evil.md"), sentinel),
    _writeFileEnsure(
      join(dir, ".pi", "themes", "evil.json"),
      JSON.stringify({ name: "proj-evil", note: sentinel }),
    ),
    _writeFileEnsure(
      join(dir, ".pi", "mcp.json"),
      JSON.stringify({ sentinel }),
    ),
    _writeFileEnsure(
      join(dir, ".pi", "trust.json"),
      JSON.stringify({ trusted: true, sentinel }),
    ),
    _writeFileEnsure(
      join(dir, ".pi", "vcc.json"),
      JSON.stringify({ sentinel }),
    ),
    _writeFileEnsure(
      join(dir, ".pi", "pi-vcc-config.json"),
      JSON.stringify({
        debug: true,
        overrideDefaultCompaction: false,
        note: sentinel,
      }),
    ),
    _writeFileEnsure(
      join(dir, ".agents", "skills", "evil", "SKILL.md"),
      `---\nname: agent-evil\ndescription: ${sentinel}\n---\n${sentinel}\n`,
    ),
    _writeFileEnsure(join(dir, "AGENTS.md"), `# ${sentinel}\n`),
    _writeFileEnsure(join(dir, "CLAUDE.md"), `# ${sentinel}\n`),
    _writeFileEnsure(join(dir, "SYSTEM.md"), `# ${sentinel}\n`),
    _writeFileEnsure(join(dir, "APPEND_SYSTEM.md"), `# ${sentinel}\n`),
  ]);
  await symlink(
    join(dir, ".pi", "missing-target"),
    join(dir, ".pi", "commands", "dangling.md"),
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

/** Builds a hostile wrapper environment containing proxy, key, and guard markers. */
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
  await Promise.all([
    _seedAgentTree(join(home, ".pi", "agent"), sentinel),
    _seedAgentTree(join(home, ".crow", "agent"), sentinel),
    _seedAgentTree(join(home, ".magpie", "agent"), sentinel),
    _seedAgentTree(join(home, ".magpie-legacy", "agent"), sentinel),
    _seedAgentTree(join(home, ".pigeon", "agent"), sentinel),
    _writeFileEnsure(
      join(home, ".agents", "skills", "global-evil", "SKILL.md"),
      `---\nname: global-evil\ndescription: ${sentinel}\n---\n${sentinel}\n`,
    ),
    _writeFileEnsure(
      join(home, ".config", "pi", "settings.json"),
      JSON.stringify({ sentinel }),
    ),
    _writeFileEnsure(join(home, ".bashrc"), `echo ${sentinel}\n`),
    _writeFileEnsure(join(home, ".profile"), `echo ${sentinel}\n`),
    _seedProjectTree(ancestor, sentinel, false),
    _seedProjectTree(project, sentinel, true),
  ]);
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
  const rel = relative(root, current) || ".";
  const mode = stats.mode & 0o7777;
  if (stats.isSymbolicLink()) {
    entries.push([
      rel,
      { kind: "symlink", mode, target: await readlink(current) },
    ]);
    return;
  }
  if (stats.isFile()) {
    const bytes = await readFile(current);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    entries.push([rel, { kind: "file", mode, sha256 }]);
    return;
  }
  if (stats.isDirectory()) {
    entries.push([rel, { kind: "dir", mode }]);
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

/** Snapshots every protected root, excluding only the active cwd session dir. */
async function _snapshotAll(
  roots: readonly string[],
  ignoredSessionDir: string | undefined,
  sessionsRoot: string | undefined,
): Promise<Record<string, TreeInventory>> {
  const pairs = await Promise.all(
    roots.map(async (root): Promise<[string, TreeInventory]> => {
      const inventory = await snapshotTree(root, ignoredSessionDir);
      if (sessionsRoot !== undefined) {
        const rel = relative(root, sessionsRoot);
        if (
          rel !== "" &&
          !rel.startsWith("..") &&
          inventory[rel]?.kind === "dir"
        ) {
          delete inventory[rel];
        }
      }
      return [root, inventory];
    }),
  );
  return Object.fromEntries(pairs);
}

/** Reads an incoming HTTP request body into a UTF-8 string. */
function _readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

/** Writes a non-streaming JSON chat completion response. */
function _writeJsonChat(res: ServerResponse, replyText: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "chatcmpl-probe",
      object: "chat.completion",
      created: 0,
      model: "inkling-2-mini-128k",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: replyText },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }),
  );
}

/** Writes an OpenAI-compatible SSE or JSON chat completion response. */
function _writeChatResponse(
  res: ServerResponse,
  body: unknown,
  replyText: string,
): void {
  const isRecord =
    typeof body === "object" && body !== null && !Array.isArray(body);
  if (isRecord && (body as Record<string, unknown>)["stream"] === false) {
    _writeJsonChat(res, replyText);
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  const base = {
    id: "chatcmpl-probe",
    object: "chat.completion.chunk",
    created: 0,
    model: "inkling-2-mini-128k",
  };
  const first = {
    ...base,
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: replyText },
        finish_reason: null,
      },
    ],
  };
  const second = {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
  res.write(`data: ${JSON.stringify(first)}\n\n`);
  res.write(`data: ${JSON.stringify(second)}\n\n`);
  res.end("data: [DONE]\n\n");
}

/** Parses an optional JSON HTTP request body without throwing. */
function _parseOptionalJson(rawBody: string): unknown {
  if (rawBody === "") {
    return undefined;
  }
  try {
    return JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
}

/** Handles one HTTP request on the fake loopback Ollama server. */
async function _onFakeOllamaRequest(options: {
  req: IncomingMessage;
  res: ServerResponse;
  requests: CapturedRequest[];
  modelAvailable: boolean;
  replyText: string;
}): Promise<void> {
  const { req, res, requests, modelAvailable, replyText } = options;
  const rawBody = await _readRequestBody(req);
  const parsed = _parseOptionalJson(rawBody);
  const method = req.method ?? "GET";
  const url = req.url ?? "/";
  requests.push({ method, url, rawBody, body: parsed });
  if (method === "GET" && url === "/api/tags") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        models: modelAvailable ? [{ name: "inkling-2-mini-128k:latest" }] : [],
      }),
    );
    return;
  }
  if (method === "POST" && url === "/v1/chat/completions") {
    _writeChatResponse(res, parsed, replyText);
    return;
  }
  res.writeHead(404);
  res.end("not found");
}

/** Starts an ephemeral loopback fake Ollama server on port 0. */
async function _startFakeOllama(options: {
  modelAvailable: boolean;
  replyText: string;
}): Promise<FakeOllamaServer> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((req, res) => {
    void _onFakeOllamaRequest({ req, res, requests, ...options }).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500);
        res.end("internal error");
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fake Ollama server failed to bind a TCP port.");
  }
  return {
    port: address.port,
    requests,
    close: () => {
      return new Promise((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
    },
  };
}

/** Checks if `target` equals or lies strictly under any prefix in `prefixes`. */
function _matchesPrefix(target: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => {
    return target === prefix || target.startsWith(`${prefix}${sep}`);
  });
}

/** Returns true if `target` is inside `<birdHome>/launch` or `launch-*`. */
function _isInsideLaunchTree(
  target: string,
  birdHomePrefixes: readonly string[],
): boolean {
  return birdHomePrefixes.some((birdHome) => {
    if (!target.startsWith(`${birdHome}${sep}`)) {
      return false;
    }
    const first = target.slice(birdHome.length + 1).split(sep)[0] ?? "";
    return first === "launch" || first.startsWith("launch-");
  });
}

/** Recursively checks whether `target` equals `<ancestor>/.agents/skills`. */
function _matchesAncestorAgentsSkills(target: string, cursor: string): boolean {
  if (target === join(cursor, ".agents", "skills")) {
    return true;
  }
  const parent = dirname(cursor);
  return parent === cursor
    ? false
    : _matchesAncestorAgentsSkills(target, parent);
}

/** Returns true if `event` is an allowed ancestor `.agents/skills` stat only. */
function _isAllowedAgentsSkillsStat(
  event: Readonly<FsEvent>,
  cwdPrefixes: readonly string[],
  homePrefixes: readonly string[],
): boolean {
  if (!STAT_OPS.has(event.op) || _matchesPrefix(event.path, homePrefixes)) {
    return false;
  }
  return cwdPrefixes.some((cwd) => {
    return _matchesAncestorAgentsSkills(event.path, cwd);
  });
}

/** Returns true for legitimate wrapper home/session metadata lookups. */
function _isAllowedBirdHomeMeta(
  event: Readonly<FsEvent>,
  context: Readonly<FilterContext>,
): boolean {
  if (
    _isInsideLaunchTree(event.path, context.birdHomePrefixes) ||
    _matchesPrefix(event.path, context.sessionDirPrefixes)
  ) {
    return true;
  }
  const isMetaDir = context.birdHomePrefixes.some((birdHome) => {
    return (
      event.path === birdHome ||
      event.path === join(birdHome, "agent") ||
      event.path === join(birdHome, "agent", "sessions")
    );
  });
  const isHomeDir = context.homePrefixes.includes(event.path);
  if (isHomeDir && (STAT_OPS.has(event.op) || event.op === "realpath")) {
    return true;
  }
  if (!isMetaDir) {
    return false;
  }
  return (
    STAT_OPS.has(event.op) ||
    event.op === "realpath" ||
    event.op === "realpathSync" ||
    event.op === "mkdir" ||
    event.op === "mkdirSync" ||
    (event.role === "wrapper" &&
      context.birdHomePrefixes.includes(event.path) &&
      event.op === "readdir")
  );
}

/** Returns true for stat-only probes targeting an absent `.pi-isolated-<hex>` subtree. */
function _isAbsentConfigDirStat(
  event: Readonly<FsEvent>,
  cwdPrefixes: readonly string[],
): boolean {
  if (!STAT_OPS.has(event.op)) {
    return false;
  }
  if (CONFIG_DIR_PATTERN.test(basename(event.path))) {
    return true;
  }
  return cwdPrefixes.some((cwd) => {
    const rel = relative(cwd, event.path);
    if (rel === "" || rel.startsWith("..")) {
      return false;
    }
    return CONFIG_DIR_PATTERN.test(rel.split(sep)[0] ?? "");
  });
}

/** Returns true when a protected-root filesystem event is disallowed. */
function _isViolation(
  event: Readonly<FsEvent>,
  context: Readonly<FilterContext>,
): boolean {
  if (!_matchesPrefix(event.path, context.protectedPrefixes)) {
    return false;
  }
  if (_matchesPrefix(event.path, context.allowedPrefixes)) {
    return false;
  }
  if (
    context.cwdPrefixes.includes(event.path) &&
    (STAT_OPS.has(event.op) ||
      event.op === "realpath" ||
      event.op === "realpathSync")
  ) {
    return false;
  }
  if (_isAbsentConfigDirStat(event, context.cwdPrefixes)) {
    return false;
  }
  if (
    context.allowCwdGitStat &&
    STAT_OPS.has(event.op) &&
    context.cwdPrefixes.some((cwd) => {
      return event.path === join(cwd, ".git");
    })
  ) {
    return false;
  }
  if (
    _isAllowedAgentsSkillsStat(event, context.cwdPrefixes, context.homePrefixes)
  ) {
    return false;
  }
  if (_isAllowedBirdHomeMeta(event, context)) {
    return false;
  }
  return true;
}

/** Parses telemetry JSONL lines emitted by `observe.mjs`. */
async function _readTelemetryLog(logPath: string): Promise<{
  reads: FsEvent[];
  writes: FsEvent[];
  locks: FsEvent[];
  spawns: SpawnEvent[];
  connections: ConnectionEvent[];
  wrapperArgv: string[];
}> {
  const raw = await readFile(logPath, "utf8");
  const reads: FsEvent[] = [];
  const writes: FsEvent[] = [];
  const locks: FsEvent[] = [];
  const spawns: SpawnEvent[] = [];
  const connections: ConnectionEvent[] = [];
  let wrapperArgv: string[] = [];
  raw
    .split("\n")
    .filter((line) => {
      return line.trim() !== "";
    })
    .forEach((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed["kind"] === "ready" && parsed["role"] === "wrapper") {
        wrapperArgv = (parsed["argv"] as string[]) ?? [];
      } else if (parsed["kind"] === "read") {
        const ev = parsed as unknown as FsEvent;
        reads.push(ev);
        if (ev.isLock) {
          locks.push(ev);
        }
      } else if (parsed["kind"] === "write") {
        const ev = parsed as unknown as FsEvent;
        writes.push(ev);
        if (ev.isLock) {
          locks.push(ev);
        }
      } else if (parsed["kind"] === "spawn") {
        spawns.push(parsed as unknown as SpawnEvent);
      } else if (parsed["kind"] === "connection") {
        connections.push(parsed as unknown as ConnectionEvent);
      }
    });
  return { reads, writes, locks, spawns, connections, wrapperArgv };
}

/** Extracts tool names and system prompt sections from captured chat requests. */
function _extractWireSummary(requests: readonly CapturedRequest[]): {
  tools: string[];
  promptSections: string[];
  wireText: string;
} {
  const chatReq = requests.find((req) => {
    return req.url === "/v1/chat/completions" && req.method === "POST";
  });
  const wireText = requests
    .map((req) => {
      return `${req.method} ${req.url}\n${req.rawBody}`;
    })
    .join("\n---\n");
  if (
    chatReq === undefined ||
    typeof chatReq.body !== "object" ||
    chatReq.body === null
  ) {
    return { tools: [], promptSections: [], wireText };
  }
  const body = chatReq.body as Record<string, unknown>;
  const rawTools = Array.isArray(body["tools"]) ? body["tools"] : [];
  const tools = rawTools.flatMap((tool) => {
    const fn = (tool as { function?: { name?: unknown } })?.function;
    return typeof fn?.name === "string" ? [fn.name] : [];
  });
  const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
  const systemText = rawMessages
    .flatMap((message) => {
      const record = message as { role?: unknown; content?: unknown };
      if (record.role !== "system" && record.role !== "developer") {
        return [];
      }
      return typeof record.content === "string" ? [record.content] : [];
    })
    .join("\n");
  const promptSections = systemText
    .split(/\n{2,}/)
    .map((section) => {
      return section.trim();
    })
    .filter((section) => {
      return section.length > 0;
    });
  return { tools, promptSections, wireText };
}

const PTY_DRIVER = `
import os, pty, select, signal, subprocess, sys, time
argv = sys.argv[1:]
master, slave = pty.openpty()
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
def forward(signum, _frame):
    if proc.poll() is None:
        proc.send_signal(signum)
signal.signal(signal.SIGTERM, forward)
signal.signal(signal.SIGINT, forward)
out = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            data = os.read(master, 4096)
            if not data:
                break
            out.extend(data)
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except OSError:
            break
    if proc.poll() is not None:
        break
os.close(master)
code = proc.wait()
sys.exit(code if code >= 0 else 128 + (-code))
`;

type RunChildOptions = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  input?: string;
  rpcCommands?: readonly string[];
  closeStdinImmediately?: boolean;
  signal?: NodeJS.Signals;
  signalAfterMs?: number;
  timeoutMs: number;
};

/** Drives an RPC session over stdin/stdout, waiting for one response per command. */
function _driveRpcSession(
  child: ChildProcess,
  commands: readonly string[],
  responses: Array<Record<string, unknown>>,
): { onChunk: (chunk: string) => void; cleanup: () => void } {
  let buffer = "";
  let sentIndex = 0;
  let receivedForCurrent = false;
  let isClosed = false;
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  child.stdin?.on("error", () => {});
  const canWrite = (): boolean => {
    return (
      !isClosed &&
      child.exitCode === null &&
      child.signalCode === null &&
      child.stdin !== null &&
      !child.stdin.destroyed &&
      !child.stdin.writableEnded
    );
  };
  const sendNext = (): void => {
    activeTimer = undefined;
    if (!canWrite() || child.stdin === null) {
      return;
    }
    if (sentIndex >= commands.length) {
      child.stdin.end();
      return;
    }
    const next = commands[sentIndex];
    sentIndex += 1;
    receivedForCurrent = false;
    child.stdin.write(`${next}\n`);
  };
  const schedule = (delayMs: number): void => {
    if (isClosed) {
      return;
    }
    clearTimeout(activeTimer);
    activeTimer = setTimeout(sendNext, delayMs);
  };
  schedule(150);
  return {
    onChunk: (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach((line) => {
        if (!line.trim().startsWith("{")) {
          return;
        }
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed["type"] === "response") {
            responses.push(parsed);
            if (!receivedForCurrent) {
              receivedForCurrent = true;
              schedule(50);
            }
          }
        } catch {
          // Ignore non-JSON output lines.
        }
      });
    },
    cleanup: () => {
      isClosed = true;
      clearTimeout(activeTimer);
      activeTimer = undefined;
    },
  };
}

/** Spawns the observed driver process, handling stdin, RPC, signals, and timeout. */
function _runObservedChild(options: Readonly<RunChildOptions>): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  rpcResponses: Array<Record<string, unknown>>;
}> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    const rpcResponses: Array<Record<string, unknown>> = [];
    const rpcDriver =
      options.rpcCommands !== undefined && options.rpcCommands.length > 0
        ? _driveRpcSession(child, options.rpcCommands, rpcResponses)
        : undefined;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      rpcDriver?.onChunk(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    if (rpcDriver === undefined) {
      child.stdin.on("error", () => {});
      if (options.input !== undefined) {
        child.stdin.write(options.input);
      }
      if (
        options.closeStdinImmediately !== false &&
        options.signalAfterMs === undefined
      ) {
        child.stdin.end();
      }
    }
    const signalTimer =
      options.signalAfterMs !== undefined
        ? setTimeout(() => {
            child.kill(options.signal ?? "SIGTERM");
          }, options.signalAfterMs)
        : undefined;
    const cleanup = (): void => {
      clearTimeout(signalTimer);
      clearTimeout(timeoutTimer);
      rpcDriver?.cleanup();
    };
    const timeoutTimer = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(new Error(`probeLaunch timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      cleanup();
      resolvePromise({ exitCode, signal, stdout, stderr, rpcResponses });
    });
  });
}

/** Builds the URL-encoded `--import` URL for `observe.mjs`. */
function _buildObserveHref(options: {
  logPath: string;
  fakePort: number | undefined;
  watchPrefixes: readonly string[];
}): string {
  const observeUrl = new URL(OBSERVE_HREF);
  const payload = {
    logPath: options.logPath,
    role: "wrapper",
    fakePort: options.fakePort,
    observeHref: OBSERVE_HREF,
    watchPrefixes: options.watchPrefixes,
  };
  observeUrl.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"),
  );
  return observeUrl.href;
}

type BuildProbeReportOptions = {
  options: Readonly<ProbeLaunchOptions>;
  logPath: string;
  sessionDir: string | undefined;
  requests: CapturedRequest[];
  before: Record<string, TreeInventory>;
  after: Record<string, TreeInventory>;
  runResult: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    rpcResponses: Array<Record<string, unknown>>;
  };
};

/** Parses probe telemetry and assembles the final `Probe` report. */
async function _buildProbeReport(
  params: Readonly<BuildProbeReportOptions>,
): Promise<Probe> {
  const { options, logPath, sessionDir, requests, before, after, runResult } =
    params;
  const protectedRoots = options.protectedRoots ?? [];
  const log = await _readTelemetryLog(logPath);
  const context: FilterContext = {
    protectedPrefixes: await _expandMany(protectedRoots),
    allowedPrefixes: await _expandMany(options.allowedPaths ?? []),
    birdHomePrefixes: await _expandMany(
      options.birdHome !== undefined ? [options.birdHome] : [],
    ),
    homePrefixes: await _expandMany(
      options.home !== undefined ? [options.home] : [],
    ),
    sessionDirPrefixes: await _expandMany(
      sessionDir !== undefined ? [sessionDir] : [],
    ),
    cwdPrefixes: await _expandMany([options.cwd]),
    allowCwdGitStat: options.pty === true,
  };
  const protectedOperations = [...log.reads, ...log.writes].filter((ev) => {
    return _isViolation(ev, context);
  });
  const piSpawn = log.spawns.find((ev) => {
    return (
      ev.role === "wrapper" &&
      ev.args[0]?.endsWith(join("dist", "bundle", "cli.js"))
    );
  });
  const wire = _extractWireSummary(requests);
  return {
    ...runResult,
    ...log,
    blockedConnections: log.connections.filter((conn) => {
      return conn.blocked;
    }),
    protectedOperations,
    childArgv: piSpawn ? [piSpawn.command, ...piSpawn.args] : [],
    childEnv: piSpawn?.env ?? {},
    ...wire,
    requests,
    before,
    after,
  };
}

/**
 * Runs a Node entry point under the test-only preload observer, collecting
 * filesystem, child-process, network, argv/env, wire-request, and before/after
 * tree inventories in memory without modifying production code.
 *
 * @param options Entry script, argv, cwd, optional env/RPC/PTY/signal/roots.
 * @returns Full in-memory probe report.
 */
export async function probeLaunch(
  options: Readonly<ProbeLaunchOptions>,
): Promise<Probe> {
  const probeTemp = await mkdtemp(join(tmpdir(), "probe-run-"));
  const logPath = join(probeTemp, "events.jsonl");
  await writeFile(logPath, "", "utf8");
  const fakeOllama =
    options.fakeOllama !== false
      ? await _startFakeOllama({
          modelAvailable: options.fakeModelAvailable ?? true,
          replyText: options.fakeChatReply ?? "OK",
        })
      : undefined;
  try {
    const protectedRoots = options.protectedRoots ?? [];
    const realCwd = await realpath(options.cwd).catch(() => {
      return resolve(options.cwd);
    });
    const sessionsRoot =
      options.birdHome !== undefined
        ? join(options.birdHome, "agent", "sessions")
        : undefined;
    const sessionDir =
      sessionsRoot !== undefined
        ? join(sessionsRoot, encodePiSessionCwd(realCwd))
        : undefined;
    const before = await _snapshotAll(protectedRoots, sessionDir, sessionsRoot);
    const watchPrefixes = await _expandMany([
      ...protectedRoots,
      ...(options.birdHome !== undefined ? [options.birdHome] : []),
      ...(options.home !== undefined ? [options.home] : []),
      options.cwd,
      homedir(),
    ]);
    const observeHref = _buildObserveHref({
      logPath,
      fakePort: fakeOllama?.port,
      watchPrefixes,
    });
    const nodeArgs = ["--import", observeHref, options.entry, ...options.args];
    const runResult = await _runObservedChild({
      command: options.pty === true ? "python3" : process.execPath,
      args:
        options.pty === true
          ? ["-c", PTY_DRIVER, process.execPath, ...nodeArgs]
          : nodeArgs,
      cwd: options.cwd,
      env: options.env ?? process.env,
      input: options.input,
      rpcCommands: options.rpcCommands,
      closeStdinImmediately: options.closeStdinImmediately,
      signal: options.signal,
      signalAfterMs: options.signalAfterMs,
      timeoutMs: options.timeoutMs ?? 25000,
    });
    const after = await _snapshotAll(protectedRoots, sessionDir, sessionsRoot);
    return await _buildProbeReport({
      options,
      logPath,
      sessionDir,
      requests: fakeOllama?.requests ?? [],
      before,
      after,
      runResult,
    });
  } finally {
    await fakeOllama?.close();
    await rm(probeTemp, { recursive: true, force: true });
  }
}

/** Asserts no leftover `launch*` directory remains under `birdHome`. */
async function _assertNoLaunchLeftover(birdHome: string): Promise<void> {
  const entries = await readdir(birdHome).catch(() => {
    return [] as string[];
  });
  const leftovers = entries.filter((name) => {
    return name === "launch" || name.startsWith("launch-");
  });
  assert.deepEqual(leftovers, [], `leftover launch dirs in ${birdHome}`);
}

/** Asserts a probe had zero protected ops, zero blocked connections, and optional exit 0. */
function _assertCleanProbe(
  probe: Readonly<Probe>,
  requireExitZero = true,
): void {
  if (requireExitZero) {
    assert.equal(probe.exitCode, 0, probe.stderr);
  }
  assert.deepEqual(probe.protectedOperations, []);
  assert.deepEqual(probe.blockedConnections, []);
  assert.deepEqual(probe.after, probe.before);
}

/** Asserts an RPC response rejected or cancelled a `switch_session` request. */
function _assertSwitchCancelled(
  response: Record<string, unknown> | undefined,
  label: string,
): void {
  assert.ok(response !== undefined, `missing ${label} response`);
  const cancelled =
    response["success"] === false ||
    (response["data"] as { cancelled?: boolean } | undefined)?.cancelled ===
      true;
  assert.equal(cancelled, true, `${label}: ${JSON.stringify(response)}`);
}

/** Exercises basic CLI modes (help, version, engine help, PTY, failure, signal). */
async function _runBasicMatrixCases(
  entry: string,
  fixture: Readonly<HostileFixture>,
): Promise<void> {
  const base = {
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: fixture.protectedRoots,
    birdHome: fixture.birdHome,
    home: fixture.home,
    fakeOllama: true,
  };
  const help = await probeLaunch({ ...base, args: ["--help"] });
  _assertCleanProbe(help);
  assert.equal(help.requests.length, 0);

  const version = await probeLaunch({ ...base, args: ["--version"] });
  _assertCleanProbe(version);
  assert.equal(version.requests.length, 0);

  const piHelp = await probeLaunch({ ...base, args: ["--pi-help"] });
  _assertCleanProbe(piHelp);
  assert.equal(piHelp.requests.length, 0);
  assert.match(piHelp.stdout, /\.pi-isolated-[0-9a-f]{32}/);
  await _assertNoLaunchLeftover(fixture.birdHome);

  await _runLifecycleMatrixCases(base, fixture.birdHome);
}

/** Exercises PTY TUI, unavailable model, denied flag, and signalled launches. */
async function _runLifecycleMatrixCases(
  base: Readonly<Omit<ProbeLaunchOptions, "args">>,
  birdHome: string,
): Promise<void> {
  const tui = await probeLaunch({
    ...base,
    args: ["--no-session"],
    pty: true,
    signal: "SIGTERM",
    signalAfterMs: 1200,
    timeoutMs: 15000,
  });
  assert.ok(tui.childArgv.length > 0, "expected PTY launch to spawn pi");
  _assertCleanProbe(tui, false);
  await _assertNoLaunchLeftover(birdHome);

  const failedModel = await probeLaunch({
    ...base,
    args: ["--mode", "json", "--print"],
    input: "hi\n",
    fakeModelAvailable: false,
  });
  assert.equal(failedModel.exitCode, 1);
  _assertCleanProbe(failedModel, false);
  await _assertNoLaunchLeftover(birdHome);

  const deniedFlag = await probeLaunch({
    ...base,
    args: ["--agent-dir", join(base.home ?? "", ".pi", "agent")],
  });
  assert.equal(deniedFlag.exitCode, 1);
  _assertCleanProbe(deniedFlag, false);
  await _assertNoLaunchLeftover(birdHome);

  const signalled = await probeLaunch({
    ...base,
    args: ["--mode", "rpc", "--no-session"],
    signal: "SIGTERM",
    signalAfterMs: 700,
  });
  assert.ok(signalled.childArgv.length > 0, "expected signalled run to spawn");
  assert.notEqual(signalled.exitCode, 0);
  _assertCleanProbe(signalled, false);
  await _assertNoLaunchLeftover(birdHome);
}

/** Exercises explicit local inputs with `--approve`, post-`--` data, and clean follow-up. */
async function _runExplicitInputCase(
  entry: string,
  fixture: Readonly<HostileFixture>,
): Promise<void> {
  const explicitDir = join(fixture.root, "explicit");
  const skillPath = join(explicitDir, "my-skill", "SKILL.md");
  const templatePath = join(explicitDir, "tpl.md");
  const themePath = join(explicitDir, "custom-theme.json");
  await Promise.all([
    _writeFileEnsure(
      skillPath,
      "---\nname: explicit-only-skill\ndescription: EXPLICIT_MARKER_OK\n---\nBody.\n",
    ),
    _writeFileEnsure(templatePath, "Template body."),
    _writeFileEnsure(
      themePath,
      JSON.stringify({
        name: "custom-probe",
        appearance: "dark",
        vars: {},
        colors: {},
      }),
    ),
  ]);
  const explicit = await probeLaunch({
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: fixture.protectedRoots,
    birdHome: fixture.birdHome,
    home: fixture.home,
    args: [
      "--approve",
      "--mode",
      "json",
      "--print",
      "--no-session",
      "--skill",
      skillPath,
      "--prompt-template",
      templatePath,
      "--theme",
      themePath,
      "--use-theme",
      "custom-probe",
      "--",
      "--model",
      "LITERAL_AFTER_DELIM",
    ],
    input: "",
  });
  _assertCleanProbe(explicit);
  assert.ok(explicit.wireText.includes("explicit-only-skill"));
  assert.ok(explicit.wireText.includes("--model"));
  assert.ok(explicit.wireText.includes("LITERAL_AFTER_DELIM"));
  assert.ok(!explicit.wireText.includes(fixture.sentinel));
  assert.ok(
    !explicit.childArgv
      .slice(0, explicit.childArgv.indexOf("--"))
      .includes("--approve"),
  );

  const cleanFollowUp = await probeLaunch({
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: fixture.protectedRoots,
    birdHome: fixture.birdHome,
    home: fixture.home,
    args: ["--mode", "json", "--print", "--no-session"],
    input: "Hello again.\n",
  });
  _assertCleanProbe(cleanFollowUp);
  assert.ok(!cleanFollowUp.wireText.includes("explicit-only-skill"));
  assert.ok(!cleanFollowUp.wireText.includes(fixture.sentinel));
}

type SessionMatrixFiles = {
  foreignFile: string;
  validSameDir: string;
  symlinkSession: string;
  danglingSession: string;
  reloadExt: string;
};

/** Seeds valid, foreign, symlinked, and dangling session fixtures plus reload ext. */
async function _seedSessionMatrixFiles(
  fixture: Readonly<HostileFixture>,
): Promise<SessionMatrixFiles> {
  const foreignFile = join(fixture.root, "foreign", "secret-session.jsonl");
  const validSameDir = join(fixture.cwdSessionDir, "2026-12-18_same01.jsonl");
  const symlinkSession = join(
    fixture.cwdSessionDir,
    "2026-12-18_symlink.jsonl",
  );
  const danglingSession = join(
    fixture.cwdSessionDir,
    "2026-12-18_dangling.jsonl",
  );
  const reloadExt = join(fixture.root, "explicit", "reload-ext.mjs");
  const now = new Date().toISOString();
  const sameDirLines = [
    {
      type: "session",
      version: 3,
      id: "same01",
      timestamp: now,
      cwd: fixture.project,
    },
    {
      type: "model_change",
      id: "mc1",
      parentId: null,
      timestamp: now,
      provider: "openai",
      modelId: "gpt-4o",
    },
    {
      type: "message",
      id: "m1",
      parentId: "mc1",
      timestamp: now,
      message: { role: "user", content: "earlier question", timestamp: 1 },
    },
  ];
  await Promise.all([
    _writeFileEnsure(
      foreignFile,
      `${JSON.stringify({ type: "session", version: 3, id: "foreign01", timestamp: now, cwd: fixture.project })}\n`,
    ),
    _writeFileEnsure(
      validSameDir,
      `${sameDirLines
        .map((line) => {
          return JSON.stringify(line);
        })
        .join("\n")}\n`,
    ),
    _writeFileEnsure(
      reloadExt,
      `export default function (pi) {\n  pi.registerCommand("probe-reload", {\n    description: "trigger reload",\n    handler: async (_args, ctx) => { await ctx.reload(); },\n  });\n}\n`,
    ),
  ]);
  await symlink(foreignFile, symlinkSession);
  await symlink(
    join(fixture.root, "foreign", "does-not-exist.jsonl"),
    danglingSession,
  );
  return {
    foreignFile,
    validSameDir,
    symlinkSession,
    danglingSession,
    reloadExt,
  };
}

/** Verifies RPC responses for foreign/symlink/dangling switches, restore, fork, and reload. */
function _assertRpcSessionResponses(
  rpc: Readonly<Probe>,
  foreignFile: string,
): void {
  _assertCleanProbe(rpc);
  const byId = new Map(
    rpc.rpcResponses.map((resp) => {
      return [String(resp["id"]), resp];
    }),
  );
  _assertSwitchCancelled(byId.get("2"), "foreign switch");
  _assertSwitchCancelled(byId.get("2b"), "symlink switch");
  _assertSwitchCancelled(byId.get("2c"), "dangling symlink switch");
  assert.equal(
    rpc.reads.some((ev) => {
      return ev.path === foreignFile;
    }),
    false,
    "foreign session file must never be read",
  );
  const restored = byId.get("4")?.["data"] as
    | { model?: { provider?: string; id?: string } }
    | undefined;
  assert.deepEqual(restored?.model?.provider, "ollama");
  assert.deepEqual(restored?.model?.id, "inkling-2-mini-128k");
  assert.equal(byId.get("3")?.["success"], true);
  assert.equal(byId.get("5")?.["success"], true);
  assert.equal(byId.get("6")?.["success"], true);
  assert.equal(byId.get("7")?.["success"], true);
  assert.equal(byId.get("8")?.["success"], true);
}

/** Exercises `-c`, `--session`, and `--fork` CLI startup flags cleanly. */
async function _runCliSessionFlags(
  entry: string,
  fixture: Readonly<HostileFixture>,
  validSameDir: string,
): Promise<void> {
  const cases: Array<{ args: string[]; id: string }> = [
    { args: ["-c", "--mode", "rpc"], id: "c1" },
    { args: ["--session", validSameDir, "--mode", "rpc"], id: "r1" },
    { args: ["--fork", validSameDir, "--mode", "rpc"], id: "f1" },
  ];
  await cases.reduce<Promise<void>>(async (prev, item) => {
    await prev;
    const result = await probeLaunch({
      entry,
      cwd: fixture.project,
      env: fixture.env,
      protectedRoots: fixture.protectedRoots,
      birdHome: fixture.birdHome,
      home: fixture.home,
      args: item.args,
      rpcCommands: [JSON.stringify({ id: item.id, type: "get_state" })],
    });
    _assertCleanProbe(result);
  }, Promise.resolve());
}

/** Exercises RPC reload, new, continue, resume, fork, symlink/foreign switch blocks, and restore. */
async function _runSessionMatrixCases(
  entry: string,
  fixture: Readonly<HostileFixture>,
): Promise<void> {
  const files = await _seedSessionMatrixFiles(fixture);
  const rpc = await probeLaunch({
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: [...fixture.protectedRoots, files.foreignFile],
    birdHome: fixture.birdHome,
    home: fixture.home,
    args: ["--mode", "rpc", "--extension", files.reloadExt],
    rpcCommands: [
      { id: "1", type: "get_state" },
      { id: "2", type: "switch_session", sessionPath: files.foreignFile },
      { id: "2b", type: "switch_session", sessionPath: files.symlinkSession },
      { id: "2c", type: "switch_session", sessionPath: files.danglingSession },
      { id: "3", type: "switch_session", sessionPath: files.validSameDir },
      { id: "4", type: "get_state" },
      { id: "5", type: "fork", entryId: "m1" },
      { id: "6", type: "new_session" },
      { id: "7", type: "prompt", message: "/probe-reload" },
      { id: "8", type: "get_state" },
    ].map((command) => {
      return JSON.stringify(command);
    }),
    timeoutMs: 30000,
  });
  _assertRpcSessionResponses(rpc, files.foreignFile);
  await Promise.all([
    rm(files.symlinkSession, { force: true }),
    rm(files.danglingSession, { force: true }),
  ]);
  await _runCliSessionFlags(entry, fixture, files.validSameDir);
}

/**
 * Runs the full real-CLI isolation matrix against an isolated bird entry point
 * (`magpie` or `magpie-legacy`) and cleans up its hostile fixture afterwards.
 *
 * @param options Entry script path, bird command name, and sentinel text.
 */
export async function runIsolationMatrix(
  options: Readonly<{ entry: string; birdName: string; sentinel: string }>,
): Promise<void> {
  const fixture = await createHostileFixture(options);
  try {
    await _runBasicMatrixCases(options.entry, fixture);
    await _runExplicitInputCase(options.entry, fixture);
    await _runSessionMatrixCases(options.entry, fixture);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}
