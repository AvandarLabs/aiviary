/** Leading CLI flag that reserves the opt-in build workflow. */
export const MAGPIE_BUILD_FLAG = "--magpie-build" as const;

/**
 * Returns `true` when raw CLI arguments reserve a leading `--magpie-build`.
 *
 * A malformed `--magpie-build=...` counts too, so that it is refused instead of
 * starting a coding session.
 */
export function isBuildInvocation(argv: readonly string[]): boolean {
  const [first = ""] = argv;
  return (
    first === MAGPIE_BUILD_FLAG || first.startsWith(`${MAGPIE_BUILD_FLAG}=`)
  );
}
