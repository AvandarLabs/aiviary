import {
  buildChildLaunchArgvSuffix,
  parseChildLaunchFromArgv,
  type ChildLaunchKind,
} from "../../rpcChild/childLaunchArgvHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import type {
  PlanningArgvParseResult,
  PlanningRpcToken,
} from "./readPolicy.types.ts";

/** Internal pi extension string flag carrying `<runId>.<nonce>`. */
export const MAGPIE_PLAN_RPC_FLAG = "magpie-plan-rpc" as const;

/** Strict lowercase hexadecimal pattern for per-launch correlation nonces. */
export const PLAN_CORRELATION_PATTERN = /^[0-9a-f]{16,64}$/;

const _PLAN_TOKEN_PATTERN = /^([0-9a-f]{32})\.([0-9a-f]{16,64})$/;

const _PLANNING_LAUNCH: ChildLaunchKind = {
  label: "planning",
  flag: MAGPIE_PLAN_RPC_FLAG,
  tokenFormat: "<runId>.<nonce>",
};

/** Formats and validates `<runId>.<nonce>` for `--magpie-plan-rpc`. */
export function buildPlanningRpcFlagFromIdentity(
  options: Readonly<{ runId: string; correlation: string }>,
): string {
  if (!PLAN_RUN_ID_PATTERN.test(options.runId)) {
    throw new Error("Planning runId must be 32 lowercase hex characters.");
  }
  if (!PLAN_CORRELATION_PATTERN.test(options.correlation)) {
    throw new Error(
      "Planning correlation nonce must be 16 to 64 lowercase hex characters.",
    );
  }
  return `${options.runId}.${options.correlation}`;
}

/** Builds the fixed child argv suffix to launch a planning RPC child. */
export function buildPlanningChildArgvSuffixFromIdentity(
  options: Readonly<{ runId: string; correlation: string }>,
): string[] {
  return buildChildLaunchArgvSuffix({
    flag: MAGPIE_PLAN_RPC_FLAG,
    token: buildPlanningRpcFlagFromIdentity(options),
  });
}

/** Parses and validates one `<runId>.<nonce>` planning RPC flag value. */
export function parsePlanningRpcFlagValue(
  rawValue: unknown,
): PlanningRpcToken | undefined {
  if (typeof rawValue !== "string") {
    return undefined;
  }
  const match = _PLAN_TOKEN_PATTERN.exec(rawValue);
  if (match === null) {
    return undefined;
  }
  const runId = match[1];
  const correlation = match[2];
  if (runId === undefined || correlation === undefined) {
    return undefined;
  }
  return { runId, correlation, token: rawValue };
}

/**
 * Inspects child `process.argv.slice(2)` to distinguish ordinary launches from
 * fixed-suffix planning RPC launches, ignoring literal data after a real `--`
 * and failing closed without coding fallback on malformed planning arguments.
 */
export function parsePlanningLaunchFromArgv(
  argv: readonly string[],
): PlanningArgvParseResult {
  const parsed = parseChildLaunchFromArgv({ argv, launch: _PLANNING_LAUNCH });
  if (parsed.kind !== "launch") {
    return parsed;
  }
  const parsedToken = parsePlanningRpcFlagValue(parsed.token);
  return parsedToken === undefined
    ? {
        kind: "invalid",
        reason: "Malformed --magpie-plan-rpc correlation token.",
      }
    : { kind: "planning", ...parsedToken };
}
