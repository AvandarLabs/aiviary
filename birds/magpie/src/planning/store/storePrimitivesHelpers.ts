import { isValidIsoTimestamp } from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";
import {
  assertValidRecordId,
  createEffectiveRecordIo,
} from "../../privateRecords/recordPrimitivesHelpers.ts";
import { createDecimalIdentityFromFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PinnedFileRef,
  PlanStoreIo,
} from "./store.types.ts";

/** Validates that `id` is strictly 32 lowercase hex characters. */
export function assertValidPlanRunId(id: string): string {
  return assertValidRecordId({ collection: "plans", id });
}

/** Fills omitted `PlanStoreIo` overrides with `node:fs/promises` defaults. */
export function makeEffectivePlanStoreIo(
  io: Readonly<PlanStoreIo> = {},
): EffectivePlanStoreIo {
  return createEffectiveRecordIo(io);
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
