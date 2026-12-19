import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  access,
  lstat,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { resolveSafeDirectory } from "../privateLaunch/privateLaunch.ts";
import type { BirdRequest } from "../runBird/runBird.ts";

/** Result of parsing user arguments for an isolated bird invocation. */
export type ParsedIsolatedArgs = {
  request: BirdRequest;
  args: string[];
};

/** Options for resolving explicit local input paths before isolation. */
export type ResolveLocalInputsOptions = {
  args: readonly string[];
  cwd: string;
  userHome: string;
  promptDir?: string;
  allowedThemeNames?: readonly string[];
};

/** A single parsed CLI token from pi 1.8.0's `dist/cli/args.js` grammar. */
export type CliToken =
  | { kind: "delimiter" }
  | { kind: "flag"; flag: string; value?: string; afterDelimiter: false }
  | { kind: "file"; raw: string; afterDelimiter: boolean }
  | { kind: "positional"; value: string; afterDelimiter: boolean };

/** Flags whose selection is forbidden on locked isolated birds. */
const MODEL_FLAGS = new Set(["--model", "--models", "--provider"]);

/** Redirect and credential flags always forbidden on isolated launches. */
const FORBIDDEN_REDIRECT_FLAGS = new Set([
  "--agent-dir",
  "--session-dir",
  "--api-key",
]);

/** Approval flags stripped before the real `--` delimiter only. */
const APPROVAL_FLAGS = new Set(["-a", "--approve"]);

/** Management subcommands that mutate auth, config, packages, or MCP state. */
const FORBIDDEN_SUBCOMMANDS = new Set([
  "auth",
  "config",
  "install",
  "remove",
  "uninstall",
  "update",
  "list",
  "mcp",
]);

/** Flags that unconditionally consume the next argument in pi 1.8.0. */
const UNCONDITIONAL_VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--models",
  "--api-key",
  "--agent-dir",
  "--session-dir",
  "--system-prompt",
  "--append-system-prompt",
  "--name",
  "-n",
  "--session",
  "--session-id",
  "--fork",
  "--export",
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--thinking",
  "--extension",
  "-e",
  "--skill",
  "--prompt-template",
  "--theme",
]);

/** Flags that consume the next argument only when it does not start with `-`. */
const CONDITIONAL_VALUE_FLAGS = new Set([
  "--mode",
  "--use-theme",
  "--tui-mode",
]);

/** Known boolean flags in pi 1.8.0 (plus bird-level `--pi-help`). */
const BOOLEAN_FLAGS = new Set([
  "-h",
  "--help",
  "--pi-help",
  "-v",
  "--version",
  "-c",
  "--continue",
  "-r",
  "--resume",
  "--no-session",
  "-nt",
  "--no-tools",
  "-nbt",
  "--no-builtin-tools",
  "-ne",
  "--no-extensions",
  "--no-mcp",
  "-ns",
  "--no-skills",
  "-np",
  "--no-prompt-templates",
  "--no-themes",
  "-nc",
  "--no-context-files",
  "--verbose",
  "-a",
  "--approve",
  "-na",
  "--no-approve",
  "--offline",
]);

/** Known long flags where `flag=value` syntax is rejected as ambiguous. */
const NO_EQUALS_KNOWN_FLAGS = new Set([
  ...UNCONDITIONAL_VALUE_FLAGS,
  ...CONDITIONAL_VALUE_FLAGS,
  ...BOOLEAN_FLAGS,
  "--print",
  "--list-models",
]);

const PROMPT_FLAGS = new Set(["--system-prompt", "--append-system-prompt"]);
const RESOURCE_FILE_FLAGS = new Set([
  "-e",
  "--extension",
  "--prompt-template",
  "--theme",
]);
const BUILTIN_THEME_NAMES = new Set(["dark", "light", "system"]);
const EARLY_AGENT_DIR_FLAG = "--agent-dir";
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

const NONLOCAL_PREFIXES = [
  "npm:",
  "git:",
  "github:",
  "gitlab:",
  "bitbucket:",
  "http:",
  "https:",
  "ssh:",
  "builtin:",
  "jsr:",
  "data:",
  "node:",
  "git@",
  "github.com/",
  "gitlab.com/",
  "bitbucket.org/",
];

const THEME_MANIFEST_SCHEMA = z.looseObject({
  name: z.string().min(1),
});

type ScanState = {
  tokens: CliToken[];
  skipUntil: number;
  afterDelimiter: boolean;
  missingValueFlags: string[];
};

/** Splits `--flag=value` into `[flag, value]` when `arg` is a long equals option. */
function _splitLongEquals(arg: string): { flag: string; hasEquals: boolean } {
  if (!arg.startsWith("--")) {
    return { flag: arg, hasEquals: false };
  }
  const equalsIndex = arg.indexOf("=");
  if (equalsIndex === -1) {
    return { flag: arg, hasEquals: false };
  }
  return { flag: arg.slice(0, equalsIndex), hasEquals: true };
}

type ConsumedOption = {
  token: CliToken;
  consumed: number;
  missingValue: boolean;
};

/** Builds a `ConsumedOption` for a flag token with an optional consumed value. */
function _flagResult(
  flag: string,
  value: string | undefined,
  missingValue = false,
): ConsumedOption {
  const token: CliToken =
    value === undefined
      ? { kind: "flag", flag, afterDelimiter: false }
      : { kind: "flag", flag, value, afterDelimiter: false };
  return { token, consumed: value === undefined ? 1 : 2, missingValue };
}

/** Handles one option argument before `--`, returning the consumed count. */
function _consumeOption(
  argv: readonly string[],
  index: number,
  arg: string,
): ConsumedOption {
  const next = argv[index + 1];
  if (_splitLongEquals(arg).hasEquals || BOOLEAN_FLAGS.has(arg)) {
    return _flagResult(arg, undefined);
  }
  if (UNCONDITIONAL_VALUE_FLAGS.has(arg)) {
    return _flagResult(arg, next, next === undefined);
  }
  if (CONDITIONAL_VALUE_FLAGS.has(arg)) {
    const valid = next !== undefined && !next.startsWith("-");
    return _flagResult(arg, valid ? next : undefined, !valid);
  }
  if (arg === "--print" || arg === "-p") {
    const takesOperand =
      next !== undefined &&
      !next.startsWith("@") &&
      (!next.startsWith("-") || next.startsWith("---"));
    return _flagResult(arg, takesOperand ? next : undefined);
  }
  if (arg === "--list-models" || arg.startsWith("--")) {
    const takesOperand =
      next !== undefined && !next.startsWith("-") && !next.startsWith("@");
    return _flagResult(arg, takesOperand ? next : undefined);
  }
  return _flagResult(arg, undefined);
}

/** Advances `state` for one argument in `argv`. */
function _scanArgument(
  state: ScanState,
  argv: readonly string[],
  arg: string,
  index: number,
): ScanState {
  if (index < state.skipUntil) {
    return state;
  }
  if (state.afterDelimiter) {
    state.tokens.push(
      arg.startsWith("@")
        ? { kind: "file", raw: arg, afterDelimiter: true }
        : { kind: "positional", value: arg, afterDelimiter: true },
    );
    return state;
  }
  if (arg === "--") {
    state.tokens.push({ kind: "delimiter" });
    state.afterDelimiter = true;
    return state;
  }
  if (arg.startsWith("@")) {
    state.tokens.push({ kind: "file", raw: arg, afterDelimiter: false });
    return state;
  }
  if (arg.startsWith("-")) {
    const { token, consumed, missingValue } = _consumeOption(argv, index, arg);
    state.tokens.push(token);
    state.skipUntil = index + consumed;
    if (missingValue) {
      state.missingValueFlags.push(arg);
    }
    return state;
  }
  state.tokens.push({ kind: "positional", value: arg, afterDelimiter: false });
  return state;
}

/**
 * Tokenizes `argv` using pi 1.8.0's `dist/cli/args.js` value consumption rules.
 *
 * @param argv Raw arguments after the command name.
 * @returns Ordered tokens plus any flags missing a required value.
 */
export function tokenizeIsolatedArgs(argv: readonly string[]): {
  tokens: CliToken[];
  missingValueFlags: string[];
} {
  const initial: ScanState = {
    tokens: [],
    skipUntil: 0,
    afterDelimiter: false,
    missingValueFlags: [],
  };
  const finalState = argv.reduce<ScanState>((state, arg, index) => {
    return _scanArgument(state, argv, arg, index);
  }, initial);
  return {
    tokens: finalState.tokens,
    missingValueFlags: finalState.missingValueFlags,
  };
}

/** Checks a single parsed flag token for forbidden redirects or ambiguous forms. */
function _findFlagError(
  token: Extract<CliToken, { kind: "flag" }>,
): string | undefined {
  const { flag, hasEquals } = _splitLongEquals(token.flag);
  if (FORBIDDEN_REDIRECT_FLAGS.has(flag)) {
    return `${flag} is not allowed on isolated launches. Remove ${token.flag} and retry.`;
  }
  if (hasEquals && NO_EQUALS_KNOWN_FLAGS.has(flag)) {
    return `${token.flag} is ambiguous in isolated mode. Use "${flag} <value>" instead.`;
  }
  if (
    token.value !== undefined &&
    (flag === "--skill" || RESOURCE_FILE_FLAGS.has(flag)) &&
    _isNonlocalSpecifier(token.value)
  ) {
    return `Nonlocal ${flag} specifier is not allowed on isolated launches: ${token.value}`;
  }
  if (
    token.value !== undefined &&
    !PROMPT_FLAGS.has(flag) &&
    token.value === EARLY_AGENT_DIR_FLAG
  ) {
    return `${flag} cannot take "${EARLY_AGENT_DIR_FLAG}" because pi scans for --agent-dir before parsing options.`;
  }
  return undefined;
}

/** Finds the first error among parsed tokens and missing-value flags. */
function _findIsolatedArgsError(
  tokens: readonly CliToken[],
  missingValueFlags: readonly string[],
): string | undefined {
  const firstKept = tokens.find((token) => {
    return !(token.kind === "flag" && APPROVAL_FLAGS.has(token.flag));
  });
  if (
    firstKept?.kind === "positional" &&
    !firstKept.afterDelimiter &&
    FORBIDDEN_SUBCOMMANDS.has(firstKept.value)
  ) {
    return `The "${firstKept.value}" management command is disabled on isolated launches. Prefix prompts with "--" if you meant literal text.`;
  }
  const flagError = tokens.reduce<string | undefined>((found, token) => {
    if (found !== undefined || token.kind !== "flag") {
      return found;
    }
    return _findFlagError(token);
  }, undefined);
  if (flagError !== undefined) {
    return flagError;
  }
  const missingFlag = missingValueFlags[0];
  if (missingFlag !== undefined) {
    return `${missingFlag} requires a value.`;
  }
  return undefined;
}

/** Reconstructs forwarded argv from tokens, stripping approval flags before `--`. */
function _tokensToForwardedArgs(tokens: readonly CliToken[]): string[] {
  const output: string[] = [];
  tokens.forEach((token) => {
    if (token.kind === "delimiter") {
      output.push("--");
      return;
    }
    if (token.kind === "file") {
      output.push(token.raw);
      return;
    }
    if (token.kind === "positional") {
      output.push(token.value);
      return;
    }
    if (APPROVAL_FLAGS.has(token.flag)) {
      return;
    }
    output.push(token.flag);
    if (token.value !== undefined) {
      output.push(token.value);
    }
  });
  return output;
}

/**
 * Parses isolated bird arguments before any I/O using pi 1.8.0 option-value
 * semantics, prioritizing help, engine help, standalone version, and locked
 * model flags, rejecting redirects/management commands, and stripping `-a` /
 * `--approve` before the real `--` delimiter only.
 *
 * @param argv Raw arguments after the command name.
 * @returns Classified request and forwarded arguments (empty unless `launch`).
 */
export function parseIsolatedArgs(argv: readonly string[]): ParsedIsolatedArgs {
  const { tokens, missingValueFlags } = tokenizeIsolatedArgs(argv);
  const flagTokens = tokens.filter(
    (token): token is Extract<CliToken, { kind: "flag" }> => {
      return token.kind === "flag";
    },
  );
  if (
    flagTokens.some((token) => {
      return token.flag === "-h" || token.flag === "--help";
    })
  ) {
    return { request: "help", args: [] };
  }
  if (
    flagTokens.some((token) => {
      return token.flag === "--pi-help";
    })
  ) {
    return { request: "pi-help", args: [] };
  }
  if (argv.length === 1 && (argv[0] === "-v" || argv[0] === "--version")) {
    return { request: "version", args: [] };
  }
  if (
    flagTokens.some((token) => {
      return MODEL_FLAGS.has(_splitLongEquals(token.flag).flag);
    })
  ) {
    return { request: "model-flag", args: [] };
  }
  const error = _findIsolatedArgsError(tokens, missingValueFlags);
  if (error !== undefined) {
    throw new Error(error);
  }
  return { request: "launch", args: _tokensToForwardedArgs(tokens) };
}

/** Returns true when `value` uses a remote, package, or builtin specifier. */
function _isNonlocalSpecifier(value: string): boolean {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (
    NONLOCAL_PREFIXES.some((prefix) => {
      return lower.startsWith(prefix);
    })
  ) {
    return true;
  }
  if (trimmed.startsWith("@")) {
    return true;
  }
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:/.test(trimmed)) {
    return true;
  }
  if (lower.startsWith("file://")) {
    return false;
  }
  return /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed);
}

/** Options for expanding a user-supplied path against `cwd` and `userHome`. */
export type ResolveUserPathOptions = {
  input: string;
  cwd: string;
  userHome: string;
  normalizeUnicodeSpaces?: boolean;
};

/** Expands `~` against `userHome`, decodes `file://`, and resolves against `cwd`. */
export function resolveUserPath(
  options: Readonly<ResolveUserPathOptions>,
): string {
  const { cwd, userHome, normalizeUnicodeSpaces = false } = options;
  let value = normalizeUnicodeSpaces
    ? options.input.replace(UNICODE_SPACES, " ")
    : options.input;
  if (value === "~") {
    return resolve(userHome);
  }
  if (
    value.startsWith("~/") ||
    (process.platform === "win32" && value.startsWith("~\\"))
  ) {
    value = join(userHome, value.slice(2));
  } else if (/^file:\/\//i.test(value)) {
    value = fileURLToPath(value);
  }
  return isAbsolute(value) ? resolve(value) : resolve(cwd, value);
}

/** Checks whether a path exists on disk. */
async function _exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Mirrors pi's `resolveReadPath` Unicode and macOS screenshot variants. */
async function _resolveAtFile(
  raw: string,
  cwd: string,
  userHome: string,
): Promise<string> {
  const stripped = raw.slice(1);
  if (stripped === "") {
    throw new Error("Empty @file argument is not allowed.");
  }
  const base = resolveUserPath({
    input: stripped,
    cwd,
    userHome,
    normalizeUnicodeSpaces: true,
  });
  const nfd = base.normalize("NFD");
  const candidates = [
    base,
    base.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    nfd,
    base.replace(/'/g, "\u2019"),
    nfd.replace(/'/g, "\u2019"),
  ];
  const matched = await candidates.reduce<Promise<string | undefined>>(
    async (previous, candidate) => {
      const found = await previous;
      if (found !== undefined) {
        return found;
      }
      return (await _exists(candidate)) ? candidate : undefined;
    },
    Promise.resolve(undefined),
  );
  return `@${matched ?? base}`;
}

/** Checks whether any subdirectory contains a nested `SKILL.md` file or symlink. */
async function _hasNestedSkill(dir: string): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.reduce<Promise<boolean>>(async (previous, entry) => {
    if (await previous) {
      return true;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      return true;
    }
    if (entry.isFile()) {
      return entry.name === "SKILL.md";
    }
    if (entry.isDirectory()) {
      return _hasNestedSkill(fullPath);
    }
    return false;
  }, Promise.resolve(false));
}

/** Confirms `resolved` holds a single root `SKILL.md` with no siblings or links. */
async function _assertSingleSkillDirectory(
  resolved: string,
  raw: string,
): Promise<string> {
  const entries = await readdir(resolved, { withFileTypes: true });
  const hasRootSkill = entries.some((entry) => {
    return entry.name === "SKILL.md" && entry.isFile();
  });
  const hasSiblingMarkdown = entries.some((entry) => {
    return (
      (entry.name !== "SKILL.md" && entry.name.endsWith(".md")) ||
      entry.isSymbolicLink()
    );
  });
  const subdirs = entries.filter((entry) => {
    return entry.isDirectory();
  });
  const hasChildSkill = await subdirs.reduce<Promise<boolean>>(
    async (prev, entry) => {
      return (await prev) || _hasNestedSkill(join(resolved, entry.name));
    },
    Promise.resolve(false),
  );
  if (!hasRootSkill || hasSiblingMarkdown || hasChildSkill) {
    throw new Error(
      `--skill directory "${raw}" would load implicit sibling skills; pass an explicit SKILL.md file instead.`,
    );
  }
  return join(resolved, "SKILL.md");
}

/** Resolves `--skill` to an explicit file, rejecting multi-skill sibling directories. */
async function _resolveSkillInput(
  raw: string,
  cwd: string,
  userHome: string,
): Promise<string> {
  const trimmed = raw.trim();
  if (_isNonlocalSpecifier(trimmed)) {
    throw new Error(`Nonlocal --skill specifier is not allowed: ${raw}`);
  }
  const resolved = resolveUserPath({ input: trimmed, cwd, userHome });
  const stats = await _statLocalResource("--skill", raw, resolved);
  if (stats.isFile()) {
    return resolved;
  }
  if (!stats.isDirectory()) {
    throw new Error(
      `--skill target must be a file or single-skill directory: ${raw}`,
    );
  }
  return _assertSingleSkillDirectory(resolved, raw);
}

/** Stats a local resource path with a clear actionable error when missing. */
async function _statLocalResource(
  flag: string,
  raw: string,
  resolved: string,
): Promise<Stats> {
  try {
    return await stat(resolved);
  } catch (error: unknown) {
    throw new Error(`Local ${flag} path does not exist: ${raw}`, {
      cause: error,
    });
  }
}

/** Resolves `-e`, `--extension`, `--prompt-template`, or `--theme` to a single file. */
async function _resolveSingleResourceFile(
  flag: string,
  raw: string,
  cwd: string,
  userHome: string,
): Promise<string> {
  const trimmed = raw.trim();
  if (_isNonlocalSpecifier(trimmed)) {
    throw new Error(`Nonlocal ${flag} specifier is not allowed: ${raw}`);
  }
  const resolved = resolveUserPath({ input: trimmed, cwd, userHome });
  const stats = await _statLocalResource(flag, raw, resolved);
  if (!stats.isFile()) {
    throw new Error(
      `${flag} directory "${raw}" may load implicit sibling resources; pass an explicit file path instead.`,
    );
  }
  return resolved;
}

/** Reads the declared theme name from an explicit `--theme` JSON file. */
async function _readThemeName(themePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(themePath, "utf8");
    const parsed = THEME_MANIFEST_SCHEMA.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.name : undefined;
  } catch {
    return undefined;
  }
}

type ResolvePromptOptions = {
  flag: string;
  value: string;
  cwd: string;
  userHome: string;
  promptDir?: string;
  materializedPrompts: string[];
};

/** Writes a colliding literal prompt to a private `0600` file inside `promptDir`. */
async function _writeMaterializedPrompt(
  promptDir: string,
  value: string,
  materializedPrompts: string[],
): Promise<string> {
  const safeDir = await resolveSafeDirectory({
    path: promptDir,
    label: "promptDir",
    createMissing: true,
  });
  const filePath = join(
    safeDir,
    `prompt-${randomBytes(12).toString("hex")}.txt`,
  );
  await writeFile(filePath, Buffer.from(value, "utf8"), {
    flag: "wx",
    mode: 0o600,
  });
  materializedPrompts.push(filePath);
  const writtenStats = await lstat(filePath);
  if (writtenStats.isSymbolicLink() || !writtenStats.isFile()) {
    throw new Error(`Materialized prompt file is unsafe: ${filePath}`);
  }
  return filePath;
}

/** Resolves `--system-prompt` / `--append-system-prompt`, materializing colliding literals. */
async function _resolvePromptOption(
  options: Readonly<ResolvePromptOptions>,
): Promise<string> {
  const { flag, value, cwd, userHome, promptDir, materializedPrompts } =
    options;
  const resolvedFile = await _tryResolveExistingFile(value, cwd, userHome);
  if (resolvedFile !== undefined || value !== EARLY_AGENT_DIR_FLAG) {
    return resolvedFile ?? value;
  }
  if (promptDir === undefined) {
    throw new Error(
      `Literal "${EARLY_AGENT_DIR_FLAG}" for ${flag} collides with pi's early --agent-dir scan; pass a prompt file or configure a private promptDir.`,
    );
  }
  return _writeMaterializedPrompt(promptDir, value, materializedPrompts);
}

/** Returns an absolute path when `value` points to an existing regular file. */
async function _tryResolveExistingFile(
  value: string,
  cwd: string,
  userHome: string,
): Promise<string | undefined> {
  if (value === "" || value.includes("\0") || /^file:\/\//i.test(value)) {
    return undefined;
  }
  try {
    const candidate = resolveUserPath({ input: value, cwd, userHome });
    const stats = await stat(candidate);
    return stats.isFile() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/** Validates `--use-theme <name[/name]>` against built-in, allowed, and explicit themes. */
function _assertAllowedThemeSelection(
  raw: string,
  allowedThemes: ReadonlySet<string>,
): void {
  const slashIndex = raw.indexOf("/");
  let names: string[];
  if (slashIndex === -1) {
    names = raw === "" ? [] : [raw];
  } else if (raw.indexOf("/", slashIndex + 1) !== -1) {
    names = [];
  } else {
    const lightTheme = raw.slice(0, slashIndex).trim();
    const darkTheme = raw.slice(slashIndex + 1).trim();
    names =
      lightTheme !== "" && darkTheme !== "" ? [lightTheme, darkTheme] : [];
  }
  if (names.length === 0) {
    throw new Error(`Invalid --use-theme value: ${raw}`);
  }
  const disallowed = names.find((name) => {
    return !allowedThemes.has(name);
  });
  if (disallowed !== undefined) {
    throw new Error(
      `--use-theme "${disallowed}" does not match a built-in or explicitly supplied --theme file.`,
    );
  }
}

type ResolveFlagValueOptions = {
  flag: string;
  value: string;
  cwd: string;
  userHome: string;
  promptDir?: string;
  allowedThemes: Set<string>;
  requestedUseThemes: string[];
  materializedPrompts: string[];
};

type ResolveTokenContext = Omit<ResolveFlagValueOptions, "flag" | "value">;

/** Resolves a single option's value argument and records explicit theme names. */
async function _resolveFlagValue(
  options: Readonly<ResolveFlagValueOptions>,
): Promise<string> {
  const { flag, value, cwd, userHome, allowedThemes } = options;
  if (flag === "--skill") {
    return _resolveSkillInput(value, cwd, userHome);
  }
  if (RESOURCE_FILE_FLAGS.has(flag)) {
    const resolved = await _resolveSingleResourceFile(
      flag,
      value,
      cwd,
      userHome,
    );
    const themeName =
      flag === "--theme" ? await _readThemeName(resolved) : undefined;
    if (themeName !== undefined) {
      allowedThemes.add(themeName);
    }
    return resolved;
  }
  if (flag === "--use-theme") {
    options.requestedUseThemes.push(value);
    return value;
  }
  if (PROMPT_FLAGS.has(flag)) {
    return _resolvePromptOption({
      flag,
      value,
      cwd,
      userHome,
      promptDir: options.promptDir,
      materializedPrompts: options.materializedPrompts,
    });
  }
  return value;
}

/** Appends the resolved argv segment(s) for a single token to `output`. */
async function _appendResolvedToken(
  token: CliToken,
  context: Readonly<ResolveTokenContext>,
  output: string[],
): Promise<void> {
  if (token.kind === "delimiter") {
    output.push("--");
    return;
  }
  if (token.kind === "positional") {
    output.push(token.value);
    return;
  }
  if (token.kind === "file") {
    output.push(await _resolveAtFile(token.raw, context.cwd, context.userHome));
    return;
  }
  output.push(token.flag);
  if (token.value !== undefined) {
    output.push(
      await _resolveFlagValue({
        ...context,
        flag: token.flag,
        value: token.value,
      }),
    );
  }
}

/**
 * Resolves explicit local resource, prompt, and `@file` arguments against the
 * original `cwd` and `userHome` (including `~`), keeping literal text, order,
 * and post-delimiter data intact while rejecting nonlocal specifiers and
 * implicit sibling directories.
 *
 * @param options Parsed launch arguments, original cwd, user home, and optional promptDir.
 * @returns New argv array with resolved absolute local paths.
 */
export async function resolveLocalInputs(
  options: Readonly<ResolveLocalInputsOptions>,
): Promise<string[]> {
  const { args, cwd, userHome, promptDir, allowedThemeNames = [] } = options;
  const { tokens } = tokenizeIsolatedArgs(args);
  const context: ResolveTokenContext = {
    cwd,
    userHome,
    promptDir,
    allowedThemes: new Set<string>([
      ...BUILTIN_THEME_NAMES,
      ...allowedThemeNames,
    ]),
    requestedUseThemes: [],
    materializedPrompts: [],
  };
  const output: string[] = [];
  try {
    await tokens.reduce(async (previous, token) => {
      await previous;
      await _appendResolvedToken(token, context, output);
    }, Promise.resolve());
    context.requestedUseThemes.forEach((selection) => {
      _assertAllowedThemeSelection(selection, context.allowedThemes);
    });
    return output;
  } catch (error: unknown) {
    await Promise.allSettled(
      context.materializedPrompts.map((filePath) => {
        return unlink(filePath);
      }),
    );
    throw error;
  }
}
