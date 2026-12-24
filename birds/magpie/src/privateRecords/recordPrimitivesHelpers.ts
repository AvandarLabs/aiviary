import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  EffectiveRecordIo,
  RecordCollection,
  RecordDescriptor,
  RecordIo,
} from "./privateRecords.types.ts";
import {
  RECORD_ENTRY_NAMES,
  RECORD_ID_PATTERN,
  RECORD_WORDING,
} from "./privateRecords.constants.ts";

/** Validates that a record ID is strictly 32 lowercase hex characters. */
export function assertValidRecordId(
  options: Readonly<Pick<RecordDescriptor, "collection" | "id">>,
): string {
  const { workflow, unit } = RECORD_WORDING[options.collection];
  if (!RECORD_ID_PATTERN.test(options.id)) {
    throw new Error(
      `Invalid ${workflow} ${unit} identifier: expected 32 hex chars.`,
    );
  }
  return options.id;
}

/** Fills omitted `RecordIo` overrides with `node:fs/promises` defaults. */
export function makeEffectiveRecordIo(
  io: Readonly<RecordIo> = {},
): EffectiveRecordIo {
  return {
    open: io.open ?? open,
    lstat: io.lstat ?? lstat,
    realpath: io.realpath ?? realpath,
    mkdir: io.mkdir ?? mkdir,
    rename: io.rename ?? rename,
    link: io.link ?? link,
    unlink: io.unlink ?? unlink,
    readdir: io.readdir ?? readdir,
    rmdir: io.rmdir ?? rmdir,
  };
}

/** Uppercases the first letter of a label that opens an error sentence. */
export function capitalizeLabel(label: string): string {
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
}

/** Builds the name that opens a record's errors: "Planning run <id>". */
export function buildRecordTitle(
  options: Readonly<Pick<RecordDescriptor, "collection" | "id">>,
): string {
  const { workflow, unit } = RECORD_WORDING[options.collection];
  return `${capitalizeLabel(workflow)} ${unit} ${options.id}`;
}

/** Builds the label of a record's own directory: "plan run directory". */
export function buildRecordDirectoryLabel(
  collection: RecordCollection,
): string {
  const { singular, unit } = RECORD_WORDING[collection];
  return `${singular} ${unit} directory`;
}

/** Builds the default prefix of a record file: `draft` for `draft.json`. */
export function buildRecordFilePrefix(fileName: string): string {
  return basename(fileName, ".json");
}

/** Builds the label of a record file: "planning draft". */
export function buildRecordFileLabel(
  options: Readonly<{ collection: RecordCollection; filePrefix: string }>,
): string {
  return `${RECORD_WORDING[options.collection].workflow} ${options.filePrefix}`;
}

/**
 * Builds the path of a listed record file.
 *
 * Refuses any other name before it is touched, because an unlisted file would
 * close the record and a separator would leave its directory.
 */
export function buildRecordFilePath(
  options: Readonly<{
    collection: RecordCollection;
    recordDirectory: string;
    fileName: string;
  }>,
): string {
  const { collection, recordDirectory, fileName } = options;
  if (!RECORD_ENTRY_NAMES[collection].includes(fileName)) {
    throw new Error(`Unknown ${collection} file name: ${fileName}.`);
  }
  return join(recordDirectory, fileName);
}
