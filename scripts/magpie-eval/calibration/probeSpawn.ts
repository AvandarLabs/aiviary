import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildPiTheme } from "@avandar/aiviary-core";
import {
  buildSterileArmEnv,
  EVAL_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../barePi/barePi.ts";
import { PINNED_PI_BIN_PATH } from "../evidence/schemas.ts";
import {
  BRAND_THEME_INPUT_SCHEMA,
  CANONICAL_SESSION_DIR,
  LEGACY_THEME_PATH,
  PI_PACKAGE_JSON_SCHEMA,
} from "./calibrationTypes.ts";
import type {
  CalibrationStepSpec,
  DefaultProbeExecResult,
  UnmodifiedLegacyProbeSpec,
} from "./calibrationTypes.ts";

const PACKAGE_VIEW_LINK_ENTRIES = [
  "README.md",
  "CHANGELOG.md",
  "docs",
  "examples",
  "schemas",
  "dist",
] as const;

const PRIVATE_LAUNCH_SUBDIRS = [
  "home",
  join("xdg", "config"),
  join("xdg", "cache"),
  join("xdg", "data"),
  join("xdg", "state"),
  "tmp",
  "agent",
  join("agent", "themes"),
  "package",
] as const;

/** Isolated temporary workspace paths for one local calibration probe. */
export type LocalProbeWorkspace = {
  probeDir: string;
  homeDir: string;
  cwd: string;
  packageDir: string;
};

/** Options for spawning one real isolated calibration probe process. */
export type SpawnDefaultProbeOptions = {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  workspace: Readonly<LocalProbeWorkspace>;
  relayUrl: URL;
  neutralInput: string;
  root: string;
  legacyBrandJson: string;
  legacyVersion: string;
};

/** Maps container workspace paths in `childArgv` to host checkout paths. */
function _buildHostProbeArgv(
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>,
  root: string,
  homeDir: string,
): string[] {
  const sessionDir = join(homeDir, "agent", "sessions", "--app--");
  const themePath = join(
    homeDir,
    "launch",
    "agent",
    "themes",
    "magpie-legacy.json",
  );
  return probe.childArgv.slice(1).map((token) => {
    if (token === CANONICAL_SESSION_DIR) {
      return sessionDir;
    }
    if (token === LEGACY_THEME_PATH) {
      return themePath;
    }
    if (token.startsWith(`${EVAL_WORKSPACE_ROOT}/`)) {
      return join(root, token.slice(EVAL_WORKSPACE_ROOT.length + 1));
    }
    return token;
  });
}

/** Creates an isolated `PI_PACKAGE_DIR` view shielding `.pi/` migrations. */
async function _preparePrivateProbePackageView(
  root: string,
  packageDir: string,
): Promise<void> {
  const piBinHost = join(
    root,
    PINNED_PI_BIN_PATH.slice(EVAL_WORKSPACE_ROOT.length + 1),
  );
  const piRoot = dirname(dirname(dirname(piBinHost)));
  const packageJsonRaw = PI_PACKAGE_JSON_SCHEMA.parse(
    JSON.parse(await readFile(join(piRoot, "package.json"), "utf8")),
  );
  const isolatedPackageJson = {
    ...packageJsonRaw,
    piConfig: {
      ...(packageJsonRaw.piConfig ?? {}),
      configDir: `.pi-isolated-${randomBytes(16).toString("hex")}`,
    },
  };
  await writeFile(
    join(packageDir, "package.json"),
    `${JSON.stringify(isolatedPackageJson, undefined, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  await Promise.all(
    PACKAGE_VIEW_LINK_ENTRIES.map((entry) => {
      return symlink(join(piRoot, entry), join(packageDir, entry));
    }),
  );
}

/** Builds the fixed Ollama-only `models.json` payload for `relayOrigin`. */
function _buildProbeModelsPayload(relayOrigin: string): string {
  return `${JSON.stringify(
    {
      providers: {
        ollama: {
          baseUrl: `${relayOrigin}/v1`,
          api: "openai-completions",
          apiKey: "ollama",
          models: [
            {
              id: "inkling-2-mini-128k",
              name: "inkling-2-mini-128k",
              input: ["text"],
              contextWindow: 131072,
              maxTokens: 32768,
              compat: { maxTokensField: "max_tokens" },
            },
          ],
        },
      },
    },
    undefined,
    2,
  )}\n`;
}

/** Writes fresh `settings.json`, `models.json`, and optional bird theme. */
async function _writeProbeAgentFiles(options: {
  agentDir: string;
  relayOrigin: string;
  legacyBrandJson: string | undefined;
  needsTheme: boolean;
}): Promise<void> {
  const { agentDir, relayOrigin, legacyBrandJson, needsTheme } = options;
  await Promise.all([
    writeFile(
      join(agentDir, "settings.json"),
      `${JSON.stringify({ enableAnalytics: false }, undefined, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    ),
    writeFile(
      join(agentDir, "models.json"),
      _buildProbeModelsPayload(relayOrigin),
      { flag: "wx", mode: 0o600 },
    ),
  ]);
  if (needsTheme && legacyBrandJson !== undefined) {
    const brand = BRAND_THEME_INPUT_SCHEMA.parse(JSON.parse(legacyBrandJson));
    await writeFile(
      join(agentDir, "themes", "magpie-legacy.json"),
      `${JSON.stringify(buildPiTheme(brand), undefined, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
  }
}

/** Builds the sterile environment for a direct incremental probe. */
function _buildDirectProbeEnv(options: {
  launchRoot: string;
  agentDir: string;
  packageDir: string;
  includeBrand: boolean;
  legacyBrandJson: string | undefined;
  legacyVersion: string;
}): Record<string, string> {
  const { launchRoot, agentDir, packageDir } = options;
  const baseEnv: Record<string, string> = {
    HOME: join(launchRoot, "home"),
    USERPROFILE: join(launchRoot, "home"),
    XDG_CONFIG_HOME: join(launchRoot, "xdg", "config"),
    XDG_CACHE_HOME: join(launchRoot, "xdg", "cache"),
    XDG_DATA_HOME: join(launchRoot, "xdg", "data"),
    XDG_STATE_HOME: join(launchRoot, "xdg", "state"),
    TMPDIR: join(launchRoot, "tmp"),
    TMP: join(launchRoot, "tmp"),
    TEMP: join(launchRoot, "tmp"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_PACKAGE_DIR: packageDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PATH: process.env["PATH"] ?? EVAL_PATH,
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
  if (options.includeBrand && options.legacyBrandJson !== undefined) {
    return {
      ...baseEnv,
      AIVIARY_BRAND: options.legacyBrandJson,
      AIVIARY_BIRD_VERSION: options.legacyVersion,
    };
  }
  return baseEnv;
}

/** Builds `--import` URL for `observe.mjs` to route Ollama to `relayPort`. */
function _buildLocalRelayRedirectImport(
  root: string,
  probeDir: string,
  relayPort: number,
): string {
  const observePath = join(
    root,
    "scripts",
    "magpie-eval",
    "launchProbe",
    "observe.mjs",
  );
  const observeHref = pathToFileURL(observePath).href;
  const probeConfig = {
    logPath: join(probeDir, "observe.jsonl"),
    watchPrefixes: [],
    fakePort: relayPort,
    observeHref,
    role: "wrapper",
  };
  const url = new URL(observeHref);
  url.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(probeConfig), "utf8").toString("base64url"),
  );
  return url.href;
}

/** Spawns a Node probe child with exact env/argv and collects stdout lines. */
function _runLocalProbeChild(options: {
  argv: readonly string[];
  cwd: string;
  packageDir: string;
  env: Readonly<Record<string, string>>;
  neutralInput: string;
}): Promise<DefaultProbeExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [...options.argv], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(options.neutralInput, "utf8"));
    child.once("close", (code) => {
      const text = Buffer.concat(chunks).toString("utf8");
      resolvePromise({
        exitCode: code,
        stdoutLines: text.split("\n"),
        cwd: options.cwd,
        packageDir: options.packageDir,
      });
    });
  });
}

/** Executes unmodified `birds/magpie-legacy/src/main.ts` against `relayUrl`. */
function _spawnUnmodifiedLegacyProbe(options: {
  workspace: Readonly<LocalProbeWorkspace>;
  relayUrl: URL;
  neutralInput: string;
  root: string;
}): Promise<DefaultProbeExecResult> {
  const { workspace, relayUrl, neutralInput, root } = options;
  const legacyEntry = join(root, "birds", "magpie-legacy", "src", "main.ts");
  const relayPort = Number(relayUrl.port || "11434");
  const importArgs =
    relayPort === 11434
      ? []
      : [
          "--import",
          _buildLocalRelayRedirectImport(root, workspace.probeDir, relayPort),
        ];
  const env = buildSterileArmEnv({
    arm: "magpie-legacy",
    home: workspace.homeDir,
    path: process.env["PATH"] ?? EVAL_PATH,
  });
  return _runLocalProbeChild({
    argv: [...importArgs, legacyEntry, "--mode", "json", "--print"],
    cwd: workspace.cwd,
    packageDir: workspace.packageDir,
    env,
    neutralInput,
  });
}

/** Creates sterile private launch directories under `workspace.homeDir`. */
async function _createProbeLaunchDirs(
  homeDir: string,
): Promise<{ launchRoot: string; agentDir: string }> {
  const launchRoot = join(homeDir, "launch");
  await Promise.all([
    mkdir(join(homeDir, "agent", "sessions", "--app--"), {
      recursive: true,
      mode: 0o700,
    }),
    ...PRIVATE_LAUNCH_SUBDIRS.map((subdir) => {
      return mkdir(join(launchRoot, subdir), { recursive: true, mode: 0o700 });
    }),
  ]);
  return { launchRoot, agentDir: join(launchRoot, "agent") };
}

/** Spawns one real isolated calibration probe (steps 0-7 or unmodified B). */
export async function spawnDefaultCalibrationProbe(
  options: Readonly<SpawnDefaultProbeOptions>,
): Promise<DefaultProbeExecResult> {
  const { probe, workspace, relayUrl, neutralInput, root } = options;
  if (probe.label === "unmodified-legacy") {
    return _spawnUnmodifiedLegacyProbe({
      workspace,
      relayUrl,
      neutralInput,
      root,
    });
  }
  const { launchRoot, agentDir } = await _createProbeLaunchDirs(
    workspace.homeDir,
  );
  await _preparePrivateProbePackageView(root, workspace.packageDir);
  await _writeProbeAgentFiles({
    agentDir,
    relayOrigin: relayUrl.origin,
    legacyBrandJson: options.legacyBrandJson,
    needsTheme: probe.childArgv.includes("--theme"),
  });
  const env = _buildDirectProbeEnv({
    launchRoot,
    agentDir,
    packageDir: workspace.packageDir,
    includeBrand: probe.label !== "bare",
    legacyBrandJson: options.legacyBrandJson,
    legacyVersion: options.legacyVersion,
  });
  return _runLocalProbeChild({
    argv: _buildHostProbeArgv(probe, root, workspace.homeDir),
    cwd: workspace.cwd,
    packageDir: workspace.packageDir,
    env,
    neutralInput,
  });
}
