import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { z } from "zod";
import { isRecord, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import { compareCodeUnits } from "../shared/primitives.ts";

/** Converts an unknown value into canonical key-sorted JSON. */
function _sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(_sortJsonValue);
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => {
        return entryValue !== undefined;
      })
      .sort(([left], [right]) => {
        return compareCodeUnits(left, right);
      })
      .map(([key, entryValue]) => {
        return [key, _sortJsonValue(entryValue)] as const;
      });
    return Object.fromEntries(entries);
  }
  return value;
}

/**
 * Serializes a JSON-compatible value with recursively sorted object keys and
 * no whitespace for deterministic SHA-256 hashing.
 *
 * @param value Value to canonicalize.
 * @returns Deterministic JSON string.
 */
export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(_sortJsonValue(value));
}

/**
 * Computes the lowercase hexadecimal SHA-256 digest of a UTF-8 string or bytes.
 *
 * @param input Input bytes or string.
 * @returns 64-character hex digest.
 */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Returns a shallow copy of `record` with keys sorted by UTF-16 code units.
 *
 * @param record Source key-value map.
 * @returns Key-sorted record copy.
 */
export function sortRecord<T>(
  record: Readonly<Record<string, T>>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => {
      return compareCodeUnits(left, right);
    }),
  );
}

/**
 * Returns true when `candidate` lies strictly inside `root`.
 *
 * @param root Containing directory path.
 * @param candidate Path to test.
 * @returns True if `candidate` is a strict descendant of `root`.
 */
export function isStrictlyWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/**
 * Returns true when `candidate` equals `root` or lies strictly inside it.
 *
 * @param root Containing directory path.
 * @param candidate Path to test.
 * @returns True if `candidate` is `root` or a descendant of `root`.
 */
export function isWithinOrEqual(root: string, candidate: string): boolean {
  return candidate === root || isStrictlyWithin(root, candidate);
}

/**
 * Reads a verified regular non-symlink file with canonical ancestors
 * synchronously.
 *
 * @param filePath Canonical path to the regular file.
 * @param label Human-readable label for error messages.
 * @returns File contents buffer.
 */
export function readRegularFileSyncSafe(
  filePath: string,
  label: string,
): Buffer {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = realpathSync(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return readFileSync(filePath);
}

/**
 * Reads and validates a canonical non-symlink JSON file against `schema`.
 *
 * @param filePath Canonical path to the JSON file.
 * @param schema Zod schema to validate the parsed payload.
 * @param label Human-readable label for error messages.
 * @returns Validated JSON payload.
 */
export async function readJsonWithSchema<T>(
  filePath: string,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const canonical = await realpath(filePath);
  if (canonical !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const raw = (await readRegularNoFollow(filePath, label)).toString("utf8");
  const parsed = schema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`${label} failed schema validation.`);
  }
  return parsed.data;
}

/**
 * Executes an async mapper over `items` in sequential fixed-size batches.
 *
 * @param items Input elements to map.
 * @param batchSize Maximum concurrent operations per batch.
 * @param mapper Async transform applied to each item.
 * @returns Mapped results in original input order.
 */
export async function mapInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize);
    const chunk = await Promise.all(batch.map(mapper));
    results.push(...chunk);
  }
  return results;
}
