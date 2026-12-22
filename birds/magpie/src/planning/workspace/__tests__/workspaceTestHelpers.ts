import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeDeclarationDigestFromChecks } from "../../../guards/evidence/declarations/declarationsHelpers.ts";

/** Declaration digest for the shared single `dates` check fixture. */
export const DATES_DIGEST = makeDeclarationDigestFromChecks([
  { id: "dates", command: "pnpm test dates" },
]);

/** Declaration digest for an empty declared check list. */
export const EMPTY_DIGEST = makeDeclarationDigestFromChecks([]);

/** Valid 32-hex planning run identifier used across workspace tests. */
export const PLAN_RUN_ID = "0123456789abcdef0123456789abcdef";

/** Secondary 32-hex planning run identifier for digest differentiation. */
export const OTHER_RUN_ID = "fedcba9876543210fedcba9876543210";

/** Writes the shared dates fixture file (`src/date.ts` line 1). */
export async function writeDatesFixtureFile(cwd: string): Promise<string> {
  const srcDir = join(cwd, "src");
  await mkdir(srcDir, { recursive: true });
  const datePath = join(srcDir, "date.ts");
  await writeFile(datePath, "return null\n", "utf8");
  return datePath;
}

/** Returns `true` when `targetPath` exists without following links. */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}
