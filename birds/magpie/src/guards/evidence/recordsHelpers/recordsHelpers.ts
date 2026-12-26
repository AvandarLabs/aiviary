import type { z } from "zod";
import {
  MAX_DECLARED_CHECKS,
  MAX_LEDGER_CHECKS,
} from "../declarations/declarationsHelpers.ts";
import {
  MAX_LEDGER_LINE_BYTES,
  type LedgerRecord,
} from "./recordPrimitivesHelpers.ts";
import { createLedgerRecordSchema } from "./recordSchemaHelpers.ts";

export {
  LEDGER_FILENAME,
  LEDGER_RECORD_VERSION,
  MANIFEST_RELATIVE_PATH,
  MAX_CHECK_TAIL_BYTES,
  MAX_LEDGER_LINE_BYTES,
  MAX_REPAIR_COUNT,
  SPILL_RELATIVE_PATH_PATTERN,
  isKnownTreeDigest,
  isValidIsoTimestamp,
  type CheckFailureKind,
  type CheckPhase,
  type CheckResult,
  type CheckSpillStatus,
  type DeclaredSelection,
  type End,
  type EndRecord,
  type EvidenceVerdict,
  type LedgerRecord,
  type ResultRecord,
  type RetainedSpillRef,
  type RunRecord,
  type SerializedFileIdentity,
  type TreeDigestOrUnknown,
} from "./recordPrimitivesHelpers.ts";
export {
  END_RECORD_SCHEMA,
  RESULT_RECORD_SCHEMA,
  createLedgerRecordSchema,
  createRunRecordSchema,
} from "./recordSchemaHelpers.ts";

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const _WRITTEN_RECORD_SCHEMA = createLedgerRecordSchema(MAX_LEDGER_CHECKS);

/**
 * Validates `record` against the ledger limits and encodes one bounded
 * newline-terminated UTF-8 JSONL line.
 *
 * Called by `ledgerHelpers` before every append so malformed or oversized
 * records never reach disk.
 */
export function encodeLedgerRecordLine(record: Readonly<LedgerRecord>): Buffer {
  const validated = _WRITTEN_RECORD_SCHEMA.parse(record);
  const serialized = JSON.stringify(validated);
  if (serialized.includes("\n") || serialized.includes("\r")) {
    throw new Error("Encoded ledger record contains an unescaped line break.");
  }
  const lineBuffer = Buffer.from(`${serialized}\n`, "utf8");
  if (lineBuffer.byteLength > MAX_LEDGER_LINE_BYTES) {
    throw new Error(
      "Encoded ledger record exceeds the 128 KiB JSONL line limit.",
    );
  }
  return lineBuffer;
}

/** Decodes and Zod-validates one non-empty line within the 128 KiB cap. */
function _parseOneLedgerLine(
  options: Readonly<{ line: string; schema: z.ZodType<LedgerRecord> }>,
): LedgerRecord {
  const { line, schema } = options;
  if (line.length === 0 || line.includes("\r")) {
    throw new Error("Ledger contains an empty or CR-terminated line.");
  }
  if (Buffer.byteLength(line, "utf8") + 1 > MAX_LEDGER_LINE_BYTES) {
    throw new Error("Ledger line exceeds the 128 KiB JSONL line limit.");
  }
  const parsedJson: unknown = (() => {
    try {
      return JSON.parse(line);
    } catch (error: unknown) {
      throw new Error("Ledger contains malformed JSON.", { cause: error });
    }
  })();
  return schema.parse(parsedJson);
}

/**
 * Strictly decodes UTF-8 JSONL bytes from a ledger into validated records.
 *
 * Rejects empty buffers, missing trailing newlines, invalid UTF-8 bytes,
 * blank or CR lines, lines over 128 KiB, a run with more than `maxChecks`
 * checks, and any other schema violation.
 */
export function decodeLedgerLines(
  options: Readonly<{ rawBytes: Readonly<Uint8Array>; maxChecks?: number }>,
): LedgerRecord[] {
  const { rawBytes, maxChecks = MAX_DECLARED_CHECKS } = options;
  const schema = createLedgerRecordSchema(maxChecks);
  if (rawBytes.byteLength === 0) {
    throw new Error("Ledger file is empty.");
  }
  if (rawBytes[rawBytes.byteLength - 1] !== 0x0a) {
    throw new Error("Ledger file is torn or missing a trailing newline.");
  }
  const decodedText = (() => {
    try {
      return _STRICT_UTF8_DECODER.decode(rawBytes);
    } catch (error: unknown) {
      throw new Error("Ledger file contains invalid UTF-8 bytes.", {
        cause: error,
      });
    }
  })();
  return decodedText
    .slice(0, -1)
    .split("\n")
    .map((line) => {
      return _parseOneLedgerLine({ line, schema });
    });
}
