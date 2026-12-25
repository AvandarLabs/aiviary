import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";
import {
  buildChildLaunchArgvSuffix,
  parseChildLaunchFromArgv,
  type ChildLaunchKind,
} from "../../rpcChild/childLaunchArgvHelpers.ts";
import type {
  BuildArgvParseResult,
  BuildRpcToken,
} from "./buildChild.types.ts";

/** Internal pi extension string flag carrying `<buildId>.<nonce>`. */
export const MAGPIE_BUILD_RPC_FLAG = "magpie-build-rpc" as const;

/** Strict pattern for the random value that identifies one build child. */
export const BUILD_NONCE_PATTERN = /^[0-9a-f]{32}$/;

const _BUILD_LAUNCH: ChildLaunchKind = {
  label: "build",
  flag: MAGPIE_BUILD_RPC_FLAG,
  tokenFormat: "<buildId>.<nonce>",
};

/** Builds the fixed arguments that launch a build child. */
export function buildBuildChildArgvSuffix(
  options: Readonly<{ buildId: string; nonce: string }>,
): string[] {
  const { buildId, nonce } = options;
  if (!RECORD_ID_PATTERN.test(buildId) || !BUILD_NONCE_PATTERN.test(nonce)) {
    throw new Error(
      "A build ID and its launch nonce must each be 32 lowercase hex characters.",
    );
  }
  return buildChildLaunchArgvSuffix({
    flag: MAGPIE_BUILD_RPC_FLAG,
    token: `${buildId}.${nonce}`,
  });
}

/** Splits a launch token, or returns `undefined` if it is malformed. */
function _parseBuildToken(token: string): BuildRpcToken | undefined {
  const [buildId, nonce, ...rest] = token.split(".");
  return buildId !== undefined &&
    nonce !== undefined &&
    rest.length === 0 &&
    RECORD_ID_PATTERN.test(buildId) &&
    BUILD_NONCE_PATTERN.test(nonce)
    ? { buildId, nonce, token }
    : undefined;
}

/**
 * Inspects a child's `process.argv.slice(2)` for a build launch.
 *
 * Fails closed: malformed build arguments never become an ordinary session.
 */
export function parseBuildLaunchFromArgv(
  argv: readonly string[],
): BuildArgvParseResult {
  const parsed = parseChildLaunchFromArgv({ argv, launch: _BUILD_LAUNCH });
  if (parsed.kind !== "launch") {
    return parsed;
  }
  const buildToken = _parseBuildToken(parsed.token);
  return buildToken === undefined
    ? {
        kind: "invalid",
        reason: `Malformed --${MAGPIE_BUILD_RPC_FLAG} launch token.`,
      }
    : { kind: "build", ...buildToken };
}
