import { join } from "node:path";
import type { z } from "zod";
import { canonicalizeJson } from "../baseline/baseline.ts";
import { ATTEMPT_SCHEMA } from "./attemptSchemas.ts";
import type { Attempt } from "./attemptSchemas.ts";
import { EVIDENCE_KIND_SCHEMA } from "./baseSchemas.ts";
import type { EvidenceKind } from "./baseSchemas.ts";
import { CAMPAIGN_SCHEMA } from "./campaignSchemas.ts";
import type { Campaign } from "./campaignSchemas.ts";
import { assertNoLeakedBytes, parseStrictSafe } from "./leakScan.ts";
import { RESOURCES_LIST_SCHEMA } from "./resourceSchemas.ts";
import type { Resource } from "./resourceSchemas.ts";
import {
  ensurePrivateOutDir,
  readOptionalRegularFile,
  writeAtomicPrivateFile,
} from "./atomicIo.ts";
import { getValidatedOut } from "./safePaths.ts";
import { SUMMARY_SCHEMA } from "./summarySchemas.ts";
import type { Summary } from "./summarySchemas.ts";

/** Options accepted by `saveEvidence`. */
export type SaveEvidenceOptions = {
  out: string;
  kind: string;
  value: unknown;
  inputs?: string;
  sentinels?: readonly string[];
};

/** Validated evidence set returned by `readEvidence`. */
export type ReadEvidenceResult = {
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
};

type ParseJsonFileSafeOptions<T> = {
  buffer: Buffer;
  schema: z.ZodType<T>;
  label: string;
  forbiddenPaths: readonly string[];
};

/** Validates an unknown payload for `kind` and returns its parsed value. */
function _validateByKind(
  kind: Exclude<EvidenceKind, "attempt">,
  value: unknown,
): Campaign | Resource[] | Summary {
  if (kind === "campaign") {
    return parseStrictSafe(CAMPAIGN_SCHEMA, value, "campaign");
  }
  if (kind === "resources") {
    return parseStrictSafe(RESOURCES_LIST_SCHEMA, value, "resources");
  }
  return parseStrictSafe(SUMMARY_SCHEMA, value, "summary");
}

/** Parses and validates every line of an existing `attempts.jsonl` buffer. */
function _parseAttemptsJsonl(
  raw: Buffer,
  forbiddenPaths: readonly string[],
): Attempt[] {
  const lines = raw
    .toString("utf8")
    .split("\n")
    .filter((line) => {
      return line.length > 0;
    });
  return lines.map((line, index) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      throw new Error(
        `Evidence attempts.jsonl line ${index + 1} is invalid JSON.`,
      );
    }
    const label = `attempt[${index}]`;
    const attempt = parseStrictSafe(ATTEMPT_SCHEMA, parsedJson, label);
    assertNoLeakedBytes(attempt, line, { label, forbiddenPaths });
    return attempt;
  });
}

/** Parses UTF-8 JSON buffer with strict schema and leak scan. */
function _parseJsonFileSafe<T>(
  options: Readonly<ParseJsonFileSafeOptions<T>>,
): T {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(options.buffer.toString("utf8"));
  } catch {
    throw new Error(`Evidence ${options.label} is invalid JSON.`);
  }
  const validated = parseStrictSafe(options.schema, rawJson, options.label);
  assertNoLeakedBytes(validated, options.buffer, {
    label: options.label,
    forbiddenPaths: options.forbiddenPaths,
  });
  return validated;
}

/** Appends one validated attempt to `attempts.jsonl` atomically (0600). */
async function _appendAttemptAtomic(
  canonicalOut: string,
  attempt: Readonly<Attempt>,
  forbiddenPaths: readonly string[],
): Promise<void> {
  const existing = await readOptionalRegularFile(
    join(canonicalOut, "attempts.jsonl"),
    "attempts.jsonl",
  );
  const priorRows =
    existing === undefined ? [] : _parseAttemptsJsonl(existing, forbiddenPaths);
  const combined = `${[...priorRows, attempt]
    .map((row) => {
      return canonicalizeJson(row);
    })
    .join("\n")}\n`;
  await writeAtomicPrivateFile(
    canonicalOut,
    "attempts.jsonl",
    Buffer.from(combined, "utf8"),
  );
}

/** Maps a non-attempt evidence kind to its retained filename. */
function _fileNameForKind(kind: Exclude<EvidenceKind, "attempt">): string {
  if (kind === "campaign") {
    return "campaign.json";
  }
  return kind === "resources" ? "resources.json" : "summary.json";
}

/**
 * Validates `value` against the strict schema for `kind`, scans serialized
 * bytes for leaks before touching disk, and persists atomically (`0700` dir,
 * `0600` files, exclusive temp + `fsync` + `rename`) outside any Git repo.
 *
 * @param options Destination `out`, `kind`, payload `value`, and guards.
 */
export async function saveEvidence(
  options: Readonly<SaveEvidenceOptions>,
): Promise<void> {
  const kindParsed = EVIDENCE_KIND_SCHEMA.safeParse(options.kind);
  if (!kindParsed.success) {
    throw new Error("Unsupported evidence record kind.");
  }
  const kind = kindParsed.data;
  const { canonicalOut, exists, canonicalInputs } = await getValidatedOut(
    options.out,
    options.inputs,
  );
  const forbiddenPaths = [
    canonicalOut,
    options.out,
    ...(canonicalInputs !== undefined ? [canonicalInputs] : []),
    ...(options.inputs !== undefined ? [options.inputs] : []),
  ];
  if (kind === "attempt") {
    const attempt = parseStrictSafe(ATTEMPT_SCHEMA, options.value, "attempt");
    const serialized = `${canonicalizeJson(attempt)}\n`;
    assertNoLeakedBytes(attempt, serialized, {
      label: kind,
      forbiddenPaths,
      sentinels: options.sentinels,
    });
    await ensurePrivateOutDir(canonicalOut, exists);
    await _appendAttemptAtomic(canonicalOut, attempt, forbiddenPaths);
    return;
  }
  const validated = _validateByKind(kind, options.value);
  const serialized = `${JSON.stringify(validated, undefined, 2)}\n`;
  assertNoLeakedBytes(validated, serialized, {
    label: kind,
    forbiddenPaths,
    sentinels: options.sentinels,
  });
  await ensurePrivateOutDir(canonicalOut, exists);
  await writeAtomicPrivateFile(
    canonicalOut,
    _fileNameForKind(kind),
    Buffer.from(serialized, "utf8"),
  );
}

/**
 * Reads and re-validates persisted sanitized evidence from `out`, rejecting
 * symlinks, Git repositories, malformed JSON, schema violations, and leaks.
 *
 * @param out Private campaign evidence destination directory.
 * @returns Validated campaign, resources array, and attempts array.
 */
export async function readEvidence(out: string): Promise<ReadEvidenceResult> {
  const { canonicalOut, exists } = await getValidatedOut(out);
  if (!exists) {
    throw new Error("Evidence destination directory does not exist.");
  }
  const forbiddenPaths = [canonicalOut, out];
  const [campaignBuf, resourcesBuf, attemptsBuf] = await Promise.all([
    readOptionalRegularFile(
      join(canonicalOut, "campaign.json"),
      "campaign.json",
    ),
    readOptionalRegularFile(
      join(canonicalOut, "resources.json"),
      "resources.json",
    ),
    readOptionalRegularFile(
      join(canonicalOut, "attempts.jsonl"),
      "attempts.jsonl",
    ),
  ]);
  if (campaignBuf === undefined) {
    throw new Error("Missing required campaign.json in evidence destination.");
  }
  const campaign = _parseJsonFileSafe({
    buffer: campaignBuf,
    schema: CAMPAIGN_SCHEMA,
    label: "campaign",
    forbiddenPaths,
  });
  const resources =
    resourcesBuf === undefined
      ? []
      : _parseJsonFileSafe({
          buffer: resourcesBuf,
          schema: RESOURCES_LIST_SCHEMA,
          label: "resources",
          forbiddenPaths,
        });
  const attempts =
    attemptsBuf === undefined
      ? []
      : _parseAttemptsJsonl(attemptsBuf, forbiddenPaths);
  return { campaign, resources, attempts };
}
