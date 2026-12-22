/** Leading CLI flag reserving the opt-in Magpie planning workflow. */
export const MAGPIE_PLAN_FLAG = "--magpie-plan" as const;

const _PLANNING_RPC_TOKEN_PATTERN = /^[0-9a-f]{32}\.[0-9a-f]{16,64}$/;

/**
 * Returns `true` when raw CLI arguments reserve leading `--magpie-plan`
 * (including malformed `--magpie-plan=...` so it never falls back to coding).
 */
export function isPlanningInvocation(argv: readonly string[]): boolean {
  const first = argv[0];
  return (
    first === MAGPIE_PLAN_FLAG ||
    (first !== undefined && first.startsWith(`${MAGPIE_PLAN_FLAG}=`))
  );
}

/**
 * Returns `true` only for Magpie's exact internal planning RPC child argv
 * (`--mode rpc --no-session --magpie-plan-rpc <32-hex>.<16..64-hex>`).
 */
export function isPlanningRpcChildArgv(argv: readonly string[]): boolean {
  return (
    argv.length === 5 &&
    argv[0] === "--mode" &&
    argv[1] === "rpc" &&
    argv[2] === "--no-session" &&
    argv[3] === "--magpie-plan-rpc" &&
    _PLANNING_RPC_TOKEN_PATTERN.test(argv[4] ?? "")
  );
}
