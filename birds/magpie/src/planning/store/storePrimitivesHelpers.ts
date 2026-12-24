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
import { isValidIsoTimestamp } from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import { createDecimalIdentityFromFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PinnedFileRef,
  PlanStoreIo,
} from "./store.types.ts";

/** Validates that `id` is strictly 32 lowercase hex characters. */
export function assertValidPlanRunId(id: string): string {
  if (!PLAN_RUN_ID_PATTERN.test(id)) {
    throw new Error("Invalid planning run identifier: expected 32 hex chars.");
  }
  return id;
}

/** Fills omitted `PlanStoreIo` overrides with `node:fs/promises` defaults. */
export function makeEffectivePlanStoreIo(
  io: Readonly<PlanStoreIo> = {},
): EffectivePlanStoreIo {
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

/** Returns a validated ISO-8601 timestamp from an optional clock. */
export function getPlanTimestamp(now?: () => string): string {
  const timestamp = now === undefined ? new Date().toISOString() : now();
  if (!isValidIsoTimestamp(timestamp)) {
    throw new Error("Planning store timestamp must be a valid ISO-8601 value.");
  }
  return timestamp;
}

/** Encodes a published `{ identity, sha256 }` into a `PinnedFileRef`. */
export function createPinnedFileRefFromPublication(
  published: Readonly<{ identity: FileIdentity; sha256: string }>,
): PinnedFileRef {
  return {
    identity: createDecimalIdentityFromFileIdentity(published.identity),
    sha256: published.sha256,
  };
}

/** Compares two optional `PinnedFileRef` values by exact `(dev, ino, sha)`. */
export function arePinnedFileRefsEqual(
  options: Readonly<{
    left: Readonly<PinnedFileRef> | undefined;
    right: Readonly<PinnedFileRef> | undefined;
  }>,
): boolean {
  const { left, right } = options;
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    left.sha256 === right.sha256 &&
    left.identity.dev === right.identity.dev &&
    left.identity.ino === right.identity.ino
  );
}
