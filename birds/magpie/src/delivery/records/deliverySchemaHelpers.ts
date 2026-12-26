import { z } from "zod";
import {
  CHECK_ID_PATTERN,
  isValidExcerpt,
  isValidProse,
} from "../../planning/records/recordsPathHelpers.ts";
import { isWellFormedUtf16 } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";

/** Zod schema for the full SHA-1 or SHA-256 hash of a Git object. */
export const GIT_OBJECT_ID_SCHEMA = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

/** Zod schema for the ID of a check. */
export const CHECK_ID_SCHEMA = z.string().regex(CHECK_ID_PATTERN);

/** Zod schema for a finding's ID, which names its round. */
export const FINDING_ID_SCHEMA = z.string().regex(/^R[12]F[1-4]$/);

/** Zod schema for one nonblank line. */
export const LINE_SCHEMA = z.string().refine(isValidExcerpt, {
  message: "Text must be one nonblank line within 2 KiB.",
});

/** Zod schema for nonblank text that can hold several lines. */
export const PROSE_SCHEMA = z.string().refine(isValidProse, {
  message: "Text must be nonblank well-formed Unicode within 2 KiB.",
});

/**
 * Text that the controller writes, such as manual restore steps. It has no
 * length limit, so a long explanation can never make a stop unsavable.
 */
export const CONTROLLER_TEXT_SCHEMA = z.string().refine(
  (text) => {
    return isWellFormedUtf16(text) && text.trim() !== "";
  },
  { message: "Text must be nonblank well-formed Unicode." },
);

/** Returns `true` when no two items share an ID. */
export function haveDistinctIds(
  items: ReadonlyArray<Readonly<{ id: string }>>,
): boolean {
  const ids = items.map((item) => {
    return item.id;
  });
  return new Set(ids).size === ids.length;
}

/** Zod schema for text without lone surrogates. */
export const UNICODE_SCHEMA = z.string().refine(isWellFormedUtf16, {
  message: "Text must be well-formed Unicode.",
});
