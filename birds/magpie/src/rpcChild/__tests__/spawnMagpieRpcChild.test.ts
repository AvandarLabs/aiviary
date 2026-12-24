import { describe, expect, it } from "vitest";
import { createFakeChild } from "../../planning/conversation/__tests__/createFakeChild.ts";
import type { ConversationSpawnOptions } from "../rpcChild.types.ts";
import { spawnMagpieRpcChild } from "../spawnMagpieRpcChild.ts";

type CapturedSpawn = {
  command: string;
  args: readonly string[];
  options: Readonly<ConversationSpawnOptions>;
};

/** Environment names that M6 lets a guarded child inherit. */
const M6_ALLOWED_ENV_KEYS: readonly string[] = [
  "COLORTERM",
  "COLUMNS",
  "FORCE_COLOR",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LINES",
  "LOGNAME",
  "NO_COLOR",
  "PATH",
  "SHELL",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "TZ",
  "USER",
  "USERPROFILE",
];

/** Launches a fake child with `env` and returns what the spawner received. */
function _captureSpawn(
  env: Readonly<Record<string, string | undefined>>,
): CapturedSpawn {
  const captured: CapturedSpawn[] = [];
  const { child } = createFakeChild();
  const spawned = spawnMagpieRpcChild({
    entry: "/fake/magpie/src/main.ts",
    cwd: "/fake/project",
    birdHome: "/fake/homes/magpie",
    argvSuffix: ["--mode", "rpc", "--no-session"],
    env,
    isDetached: true,
    spawnProcess: (command, args, options) => {
      captured.push({ command, args, options });
      return child;
    },
  });
  expect(spawned).toBe(child);
  const [capturedSpawn, ...extraSpawns] = captured;
  if (capturedSpawn === undefined || extraSpawns.length > 0) {
    throw new Error("Expected exactly one spawned child.");
  }
  return capturedSpawn;
}

describe("spawnMagpieRpcChild", () => {
  it("launches Node directly, without a shell and on private pipes", () => {
    const { command, args, options } = _captureSpawn({});
    expect(command).toBe(process.execPath);
    expect(args).toEqual([
      "/fake/magpie/src/main.ts",
      "--mode",
      "rpc",
      "--no-session",
    ]);
    expect(options).toEqual({
      cwd: "/fake/project",
      env: { MAGPIE_HOME: "/fake/homes/magpie" },
      detached: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
  });

  it("passes on only the M6 environment names plus MAGPIE_HOME", () => {
    const allowedEnv = Object.fromEntries(
      M6_ALLOWED_ENV_KEYS.map((key) => {
        return [key, `value of ${key}`];
      }),
    );
    const { options } = _captureSpawn({
      ...allowedEnv,
      CROW_HOME: "/fake/homes/crow",
      GH_TOKEN: "must-not-leak",
      GIT_DIR: "/fake/other.git",
      MAGPIE_HOME: "/fake/homes/other",
      NODE_OPTIONS: "--import /fake/preload.mjs",
      PI_OFFLINE: "0",
      SSH_AUTH_SOCK: "/fake/agent.sock",
    });
    expect(options.env).toEqual({
      ...allowedEnv,
      MAGPIE_HOME: "/fake/homes/magpie",
    });
  });

  it("omits an allowed name that the caller left unset", () => {
    const { options } = _captureSpawn({ PATH: "/usr/bin", TERM: undefined });
    expect(Object.keys(options.env).toSorted()).toEqual([
      "MAGPIE_HOME",
      "PATH",
    ]);
  });
});
