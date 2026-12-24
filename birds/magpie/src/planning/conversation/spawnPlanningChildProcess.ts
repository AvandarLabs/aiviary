import { spawn } from "node:child_process";
import { buildPlanningChildArgvSuffixFromIdentity } from "../readPolicy/readPolicyArgvHelpers.ts";
import type {
  ConversationChildProcess,
  ConversationSpawnFn,
  ConversationSpawnOptions,
  OpenConversationOptions,
} from "./conversation.types.ts";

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
function _buildPlanningChildEnv(
  options: Readonly<{
    birdHome: string;
    sourceEnv: Readonly<Record<string, string | undefined>>;
  }>,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  _ALLOWED_CHILD_ENV_KEYS.forEach((key) => {
    const value = options.sourceEnv[key];
    if (value !== undefined) {
      childEnv[key] = value;
    }
  });
  childEnv["MAGPIE_HOME"] = options.birdHome;
  return childEnv;
}

/** Spawns the isolated Magpie planning RPC child process with fixed argv. */
export function spawnPlanningChildProcess(
  options: Readonly<{
    openOptions: Readonly<OpenConversationOptions>;
    correlation: string;
    isDetached: boolean;
  }>,
): ConversationChildProcess {
  const { openOptions, correlation, isDetached } = options;
  const args = [
    openOptions.entry,
    ...buildPlanningChildArgvSuffixFromIdentity({
      runId: openOptions.runId,
      correlation,
    }),
  ];
  const spawnOptions: ConversationSpawnOptions = {
    cwd: openOptions.scope.cwd,
    env: _buildPlanningChildEnv({
      birdHome: openOptions.scope.birdHome,
      sourceEnv: openOptions.env ?? {},
    }),
    detached: isDetached,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  };
  const spawnFn: ConversationSpawnFn =
    openOptions.spawnProcess ??
    ((command, spawnArgs, spawnOpts) => {
      return spawn(command, [...spawnArgs], spawnOpts);
    });
  return spawnFn(process.execPath, args, spawnOptions);
}
