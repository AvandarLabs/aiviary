/** Leading CLI flag reserving the opt-in Magpie planning workflow. */
export const MAGPIE_PLAN_FLAG = "--magpie-plan" as const;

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
