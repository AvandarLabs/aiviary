import type { ConversationChildProcess } from "../../rpcChild/rpcChild.types.ts";
import { spawnMagpieRpcChild } from "../../rpcChild/spawnMagpieRpcChild/spawnMagpieRpcChild.ts";
import { buildPlanningChildArgvSuffixFromIdentity } from "../readPolicy/readPolicyArgvHelpers.ts";
import type { OpenConversationOptions } from "./conversation.types.ts";

/** Spawns the isolated Magpie planning RPC child process with fixed argv. */
export function spawnPlanningChildProcess(
  options: Readonly<{
    openOptions: Readonly<OpenConversationOptions>;
    correlation: string;
    isDetached: boolean;
  }>,
): ConversationChildProcess {
  const { openOptions, correlation, isDetached } = options;
  return spawnMagpieRpcChild({
    entry: openOptions.entry,
    cwd: openOptions.scope.cwd,
    birdHome: openOptions.scope.birdHome,
    argvSuffix: buildPlanningChildArgvSuffixFromIdentity({
      runId: openOptions.runId,
      correlation,
    }),
    env: openOptions.env ?? {},
    isDetached,
    spawnProcess: openOptions.spawnProcess,
  });
}
