import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  CAPTURED_CHAT_BODY_SCHEMA,
  TELEMETRY_LINE_SCHEMA,
} from "./probeSchemas.ts";
import type {
  CapturedRequest,
  ConnectionEvent,
  FilterContext,
  FsEvent,
  SpawnEvent,
  TelemetryLogSummary,
} from "./probeTypes.ts";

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

/** Returns canonical and raw forms of `targetPath` when resolvable. */
export async function expandPathVariants(
  targetPath: string,
): Promise<string[]> {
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
export async function expandManyPaths(
  paths: readonly string[],
): Promise<string[]> {
  const nested = await Promise.all(paths.map(expandPathVariants));
  return Array.from(new Set(nested.flat()));
}

/** Checks if `target` equals or lies under any prefix in `prefixes`. */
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

/** Returns true if `event` is an allowed ancestor `.agents/skills` stat. */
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

/** Returns true for stat-only probes on an absent `.pi-isolated-<hex>` tree. */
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
    const relativePath = relative(cwd, event.path);
    if (relativePath === "" || relativePath.startsWith("..")) {
      return false;
    }
    return CONFIG_DIR_PATTERN.test(relativePath.split(sep)[0] ?? "");
  });
}

/** Returns true when a protected-root filesystem event is disallowed. */
export function isProtectedViolation(
  event: Readonly<FsEvent>,
  context: Readonly<FilterContext>,
): boolean {
  if (
    !_matchesPrefix(event.path, context.protectedPrefixes) ||
    _matchesPrefix(event.path, context.allowedPrefixes)
  ) {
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
  return (
    !_isAllowedAgentsSkillsStat(
      event,
      context.cwdPrefixes,
      context.homePrefixes,
    ) && !_isAllowedBirdHomeMeta(event, context)
  );
}

/** Reads and classifies JSONL events written by `observe.mjs`. */
export async function readTelemetryLog(
  logPath: string,
): Promise<TelemetryLogSummary> {
  const raw = await readFile(logPath, "utf8");
  const reads: FsEvent[] = [];
  const writes: FsEvent[] = [];
  const locks: FsEvent[] = [];
  const spawns: SpawnEvent[] = [];
  const connections: ConnectionEvent[] = [];
  let wrapperArgv: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const checked = TELEMETRY_LINE_SCHEMA.safeParse(JSON.parse(line));
    if (!checked.success) {
      continue;
    }
    const event = checked.data;
    if (event.kind === "ready" && event.role === "wrapper") {
      wrapperArgv = event.argv ?? [];
    } else if (event.kind === "read") {
      reads.push(event);
      if (event.isLock) {
        locks.push(event);
      }
    } else if (event.kind === "write") {
      writes.push(event);
      if (event.isLock) {
        locks.push(event);
      }
    } else if (event.kind === "spawn") {
      spawns.push(event);
    } else if (event.kind === "connection") {
      connections.push(event);
    }
  }
  return { reads, writes, locks, spawns, connections, wrapperArgv };
}

/** Splits system/developer messages into trimmed non-empty prompt sections. */
function _extractPromptSections(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
): string[] {
  const systemText = messages
    .flatMap((message) => {
      return (message.role === "system" || message.role === "developer") &&
        typeof message.content === "string"
        ? [message.content]
        : [];
    })
    .join("\n");
  return systemText
    .split(/\n{2,}/)
    .map((section) => {
      return section.trim();
    })
    .filter((section) => {
      return section.length > 0;
    });
}

/** Extracts tool names and system prompt sections from chat requests. */
export function extractWireSummary(requests: readonly CapturedRequest[]): {
  tools: string[];
  promptSections: string[];
  wireText: string;
} {
  const chatRequest = requests.find((request) => {
    return request.url === "/v1/chat/completions" && request.method === "POST";
  });
  const wireText = requests
    .map((request) => {
      return `${request.method} ${request.url}\n${request.rawBody}`;
    })
    .join("\n---\n");
  const checkedBody =
    chatRequest === undefined
      ? undefined
      : CAPTURED_CHAT_BODY_SCHEMA.safeParse(chatRequest.body);
  if (checkedBody === undefined || !checkedBody.success) {
    return { tools: [], promptSections: [], wireText };
  }
  const tools = (checkedBody.data.tools ?? []).flatMap((tool) => {
    const name = tool.function?.name;
    return typeof name === "string" ? [name] : [];
  });
  const promptSections = _extractPromptSections(
    checkedBody.data.messages ?? [],
  );
  return { tools, promptSections, wireText };
}
