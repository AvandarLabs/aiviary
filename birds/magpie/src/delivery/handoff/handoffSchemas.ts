import { z } from "zod";
import { isWellFormedUtf16 } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import { SHA256_HEX_SCHEMA } from "../../planning/store/storeSchemaHelpers.ts";
import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";
import { TREE_CHANGE_SCHEMA } from "../records/deliverySchemas.ts";

const _TEXT_SCHEMA = z.string().refine(isWellFormedUtf16, {
  message: "Text must be well-formed Unicode.",
});
const _NONBLANK_SCHEMA = _TEXT_SCHEMA.refine((text) => {
  return text.trim() !== "";
});

/**
 * Strict Zod schema for a version-1 `handoff.json` record.
 *
 * It holds no time, so preparing the same pull request again gives the same
 * bytes and digest.
 */
export const HANDOFF_SCHEMA = z.strictObject({
  version: z.literal(1),
  buildId: z.string().regex(RECORD_ID_PATTERN),
  title: _NONBLANK_SCHEMA,
  body: _NONBLANK_SCHEMA,
  isDraft: z.boolean(),
  draftReasons: z.array(_NONBLANK_SCHEMA),
  remote: _NONBLANK_SCHEMA,
  repository: _NONBLANK_SCHEMA,
  pushAddress: _NONBLANK_SCHEMA.optional(),
  base: _NONBLANK_SCHEMA,
  branch: _NONBLANK_SCHEMA,
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  aheadSubjects: z.array(_TEXT_SCHEMA),
  files: z
    .array(
      TREE_CHANGE_SCHEMA.extend({
        /** Missing for a deleted file. */
        sha256: SHA256_HEX_SCHEMA.optional(),
      }),
    )
    .min(1),
  leftOutPaths: z.array(_NONBLANK_SCHEMA),
  mixedPaths: z.array(_NONBLANK_SCHEMA),
  startBranch: _NONBLANK_SCHEMA,
  indexSha256: SHA256_HEX_SCHEMA,
  treeSha256: SHA256_HEX_SCHEMA,
});
