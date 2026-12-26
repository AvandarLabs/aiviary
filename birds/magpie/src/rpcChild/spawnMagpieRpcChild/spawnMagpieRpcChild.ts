import { spawn } from "node:child_process";
import type {
  ConversationChildProcess,
  ConversationSpawnFn,
  ConversationSpawnOptions,
} from "../rpcChild.types.ts";

type SpawnMagpieRpcChildOptions = {
  entry: string;
  cwd: string;
  birdHome: string;
  argvSuffix: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  isDetached: boolean;
  spawnProcess?: ConversationSpawnFn;
};

const _ALLOWED_CHILD_ENV_KEYS: readonly string[] = [
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLUMNS",
  "LINES",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "TZ",
  "PATH",
  "SHELL",
  "USER",
  "LOGNAME",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TMP",
  "TEMP",
];

/** Builds a sterile child env copying only safe keys plus `MAGPIE_HOME`. */
function _buildRpcChildEnv(
  options: Readonly<{
    birdHome: string;
    sourceEnv: Readonly<Record<string, string | undefined>>;
  }>,
): Record<string, string> {
  const { birdHome, sourceEnv } = options;
  const allowedEntries = _ALLOWED_CHILD_ENV_KEYS.flatMap((key) => {
    const value = sourceEnv[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  return { ...Object.fromEntries(allowedEntries), MAGPIE_HOME: birdHome };
}

/** Spawns Magpie itself as an isolated RPC child on private pipes. */
export function spawnMagpieRpcChild(
  options: Readonly<SpawnMagpieRpcChildOptions>,
): ConversationChildProcess {
  const spawnOptions: ConversationSpawnOptions = {
    cwd: options.cwd,
    env: _buildRpcChildEnv({
      birdHome: options.birdHome,
      sourceEnv: options.env,
    }),
    detached: options.isDetached,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  };
  const spawnFn: ConversationSpawnFn =
    options.spawnProcess ??
    ((command, spawnArgs, childOptions) => {
      return spawn(command, [...spawnArgs], childOptions);
    });
  return spawnFn(
    process.execPath,
    [options.entry, ...options.argvSuffix],
    spawnOptions,
  );
}
