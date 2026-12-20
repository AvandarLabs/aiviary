import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { readRegularNoFollow } from "../shared/fsNoFollow.ts";
import { compareCodeUnits } from "../shared/primitives.ts";

/** Schema for validating relevant `pnpm-lock.yaml` sections. */
export const LOCKFILE_SCHEMA = z.looseObject({
  lockfileVersion: z.string().min(1),
  importers: z.record(
    z.string().min(1),
    z.looseObject({
      dependencies: z
        .record(z.string(), z.looseObject({ version: z.string() }))
        .optional(),
      optionalDependencies: z
        .record(z.string(), z.looseObject({ version: z.string() }))
        .optional(),
    }),
  ),
  packages: z.record(
    z.string().min(1),
    z.looseObject({
      resolution: z.looseObject({ integrity: z.string().optional() }),
      peerDependencies: z.record(z.string(), z.string()).optional(),
      peerDependenciesMeta: z
        .record(
          z.string(),
          z.strictObject({ optional: z.boolean().optional() }),
        )
        .optional(),
    }),
  ),
  snapshots: z.record(
    z.string().min(1),
    z.looseObject({
      dependencies: z.record(z.string(), z.string()).optional(),
      optionalDependencies: z.record(z.string(), z.string()).optional(),
      transitivePeerDependencies: z.array(z.string()).optional(),
    }),
  ),
});

/** Parsed `pnpm-lock.yaml` structure used for closure traversal. */
export type ParsedLockfile = z.infer<typeof LOCKFILE_SCHEMA>;

/**
 * Splits a pnpm snapshot key into package key, name, version, and peer suffix.
 *
 * @param snapshotKey Raw key from `pnpm-lock.yaml` `snapshots`.
 * @returns Parsed snapshot metadata components.
 */
export function parseSnapshotKey(snapshotKey: string): {
  packageKey: string;
  name: string;
  version: string;
  peerSuffix: string;
} {
  const parenIndex = snapshotKey.indexOf("(");
  const packageKey =
    parenIndex === -1 ? snapshotKey : snapshotKey.slice(0, parenIndex);
  const peerSuffix = parenIndex === -1 ? "" : snapshotKey.slice(parenIndex);
  const atIndex = packageKey.lastIndexOf("@");
  if (atIndex <= 0) {
    throw new Error(`Malformed pnpm snapshot key: ${snapshotKey}`);
  }
  return {
    packageKey,
    name: packageKey.slice(0, atIndex),
    version: packageKey.slice(atIndex + 1),
    peerSuffix,
  };
}

/**
 * Parses and validates `pnpm-lock.yaml` from `realRoot` without following
 * symlinks.
 *
 * @param realRoot Canonical workspace root directory.
 * @returns Validated lockfile object.
 */
export async function loadLockfile(realRoot: string): Promise<ParsedLockfile> {
  const lockPath = join(realRoot, "pnpm-lock.yaml");
  const raw = (await readRegularNoFollow(lockPath, "pnpm-lock.yaml")).toString(
    "utf8",
  );
  const parsed = LOCKFILE_SCHEMA.safeParse(parseYaml(raw));
  if (!parsed.success) {
    throw new Error("pnpm-lock.yaml failed schema validation.");
  }
  return parsed.data;
}

/**
 * Extracts sorted non-link dependency edges from a lockfile snapshot.
 *
 * @param snapshot Snapshot entry from `pnpm-lock.yaml`.
 * @returns Sorted `[name, version]` dependency tuples.
 */
export function snapshotEdges(
  snapshot: Readonly<ParsedLockfile["snapshots"][string]>,
): Array<[string, string]> {
  return [
    ...Object.entries(snapshot.dependencies ?? {}),
    ...Object.entries(snapshot.optionalDependencies ?? {}),
  ]
    .filter(([, version]) => {
      return !version.startsWith("link:");
    })
    .sort(([left], [right]) => {
      return compareCodeUnits(left, right);
    });
}
