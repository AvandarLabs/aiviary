import type { Arm } from "../barePi/barePi.ts";
import type { Attempt } from "../evidence/schemas.ts";
import type { SchedulePair } from "../schedule/schedule.ts";
import { isCompleteMeasuredRow, normalizePairRows } from "./pairNormalize.ts";

/** Result of global chronological execution-order validation across rows. */
export type ChronologyValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

/** Options accepted by `validateAttemptChronology`. */
export type ValidateAttemptChronologyOptions = {
  attempts: readonly Attempt[];
  schedulePairs: readonly SchedulePair[];
};

type ChronologyWalkState = {
  expectedPairIndex: number;
  lastGroupByPair: Map<string, number>;
  completedPairs: Set<string>;
  error?: string;
};

/** Verifies unique `actualOrder` values and optional 1..N contiguity. */
function _sortUniqueOrdinals(
  attempts: readonly Attempt[],
  requireContiguousFromOne: boolean,
): { ok: true; sorted: Attempt[] } | { ok: false; reason: string } {
  const seen = new Set<number>();
  const hasDuplicate = attempts.some((row) => {
    if (seen.has(row.actualOrder)) {
      return true;
    }
    seen.add(row.actualOrder);
    return false;
  });
  if (hasDuplicate) {
    return {
      ok: false,
      reason: "Duplicate actualOrder ordinal detected across attempt rows.",
    };
  }
  const sorted = [...attempts].sort((left, right) => {
    return left.actualOrder - right.actualOrder;
  });
  if (
    requireContiguousFromOne &&
    !sorted.every((row, index) => {
      return row.actualOrder === index + 1;
    })
  ) {
    return {
      ok: false,
      reason: "Non-contiguous global actualOrder sequence across attempt rows.",
    };
  }
  return { ok: true, sorted };
}

/** Groups chronologically sorted rows into non-interleaved pair runs. */
function _partitionChronologicalBlocks(
  sorted: readonly Attempt[],
): { ok: true; blocks: Attempt[][] } | { ok: false; reason: string } {
  const blocks: Attempt[][] = [];
  const seenKeys = new Set<string>();
  let currentKey = "";
  let interleaved = false;
  sorted.forEach((row) => {
    const key = `${row.slot.pairId}::${row.attemptGroup}`;
    if (key === currentKey && blocks.length > 0) {
      blocks[blocks.length - 1]!.push(row);
      return;
    }
    if (seenKeys.has(key)) {
      interleaved = true;
      return;
    }
    seenKeys.add(key);
    currentKey = key;
    blocks.push([row]);
  });
  if (interleaved) {
    return {
      ok: false,
      reason: "Interleaved pair or attemptGroup detected in execution order.",
    };
  }
  return { ok: true, blocks };
}

/** Checks a contiguous `(pairId, group)` block's arm cardinality and order. */
function _validateBlockArms(
  block: readonly Attempt[],
  expectedArms: readonly [Arm, Arm],
): ChronologyValidationResult {
  if (block.length < 1 || block.length > 2) {
    return { ok: false, reason: "Attempt group contains more than two rows." };
  }
  if (block[0]!.slot.arm !== expectedArms[0]) {
    return {
      ok: false,
      reason: "First arm in attempt group violates canonical pairOrder.",
    };
  }
  if (block.length === 2) {
    if (!isCompleteMeasuredRow(block[0]!)) {
      return {
        ok: false,
        reason:
          "Second arm dispatched in attempt group after an invalid first arm.",
      };
    }
    if (block[1]!.slot.arm !== expectedArms[1]) {
      return {
        ok: false,
        reason: "Second arm in attempt group violates canonical pairOrder.",
      };
    }
    if (block[1]!.actualOrder !== block[0]!.actualOrder + 1) {
      return {
        ok: false,
        reason: "Second arm actualOrder is not immediately adjacent.",
      };
    }
  }
  return { ok: true };
}

/** Advances the canonical schedule chronology walk across one block. */
function _stepScheduleChronology(
  walk: ChronologyWalkState,
  block: readonly Attempt[],
  pairMetaById: ReadonlyMap<string, { index: number; pair: SchedulePair }>,
): ChronologyWalkState {
  if (walk.error !== undefined) {
    return walk;
  }
  const first = block[0]!;
  const { pairId } = first.slot;
  const meta = pairMetaById.get(pairId);
  if (meta === undefined) {
    return { ...walk, error: `Unscheduled pairId ${pairId} in history.` };
  }
  if (walk.completedPairs.has(pairId)) {
    return { ...walk, error: `Retry after valid completion for ${pairId}.` };
  }
  if (meta.index !== walk.expectedPairIndex) {
    return {
      ...walk,
      error: `Out-of-sequence execution for ${pairId} relative to smoke and remaining-pair schedule.`,
    };
  }
  const expectedGroup = (walk.lastGroupByPair.get(pairId) ?? 0) + 1;
  if (first.attemptGroup !== expectedGroup) {
    return {
      ...walk,
      error: `Out-of-order retry attemptGroup for ${pairId}.`,
    };
  }
  const armsCheck = _validateBlockArms(block, meta.pair.arms);
  if (!armsCheck.ok) {
    return { ...walk, error: armsCheck.reason };
  }
  walk.lastGroupByPair.set(pairId, first.attemptGroup);
  if (normalizePairRows(block).ok) {
    walk.completedPairs.add(pairId);
    walk.expectedPairIndex += 1;
  }
  return walk;
}

/**
 * Validates a unique global chronological execution history across all
 * persisted rows against the canonical smoke, remaining-pair, and retry
 * sequence. Rejects duplicate ordinals, gaps, interleaved pairs, wrong arm
 * ordering, post-completion retries, and out-of-order retries.
 *
 * @param options Persisted attempt rows and canonical `schedulePairs`.
 * @returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function validateAttemptChronology(
  options: Readonly<ValidateAttemptChronologyOptions>,
): ChronologyValidationResult {
  if (options.attempts.length === 0) {
    return { ok: true };
  }
  const ordinals = _sortUniqueOrdinals(options.attempts, true);
  if (!ordinals.ok) {
    return ordinals;
  }
  const partitioned = _partitionChronologicalBlocks(ordinals.sorted);
  if (!partitioned.ok) {
    return partitioned;
  }
  const pairMetaById = new Map(
    options.schedulePairs.map((pair, index) => {
      return [pair.pairId, { index, pair }] as const;
    }),
  );
  const finalWalk = partitioned.blocks.reduce<ChronologyWalkState>(
    (walk, block) => {
      return _stepScheduleChronology(walk, block, pairMetaById);
    },
    {
      expectedPairIndex: 0,
      lastGroupByPair: new Map(),
      completedPairs: new Set(),
    },
  );
  return finalWalk.error !== undefined
    ? { ok: false, reason: finalWalk.error }
    : { ok: true };
}

/**
 * Validates standalone row chronology (unique ordinals, non-interleaved
 * blocks, valid arm ordering, and monotonic retries) without a schedule.
 *
 * @param rows Attempt rows to validate.
 * @returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function validateStandaloneRowChronology(
  rows: readonly Attempt[],
): ChronologyValidationResult {
  if (rows.length === 0) {
    return { ok: true };
  }
  const ordinals = _sortUniqueOrdinals(rows, false);
  if (!ordinals.ok) {
    return ordinals;
  }
  const partitioned = _partitionChronologicalBlocks(ordinals.sorted);
  if (!partitioned.ok) {
    return partitioned;
  }
  const lastGroupByPair = new Map<string, number>();
  const completedPairs = new Set<string>();
  const badBlock = partitioned.blocks.find((block) => {
    const first = block[0]!;
    const expectedArms: [Arm, Arm] =
      first.slot.pairOrder === "AB"
        ? ["bare-pi", "magpie-legacy"]
        : ["magpie-legacy", "bare-pi"];
    if (!_validateBlockArms(block, expectedArms).ok) {
      return true;
    }
    const prevGroup = lastGroupByPair.get(first.slot.pairId) ?? 0;
    if (
      completedPairs.has(first.slot.pairId) ||
      first.attemptGroup <= prevGroup
    ) {
      return true;
    }
    lastGroupByPair.set(first.slot.pairId, first.attemptGroup);
    if (normalizePairRows(block).ok) {
      completedPairs.add(first.slot.pairId);
    }
    return false;
  });
  return badBlock === undefined
    ? { ok: true }
    : { ok: false, reason: "Invalid standalone row chronology." };
}
