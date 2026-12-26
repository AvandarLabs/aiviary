import { z } from "zod";
import { SHA256_HEX_SCHEMA } from "../../../planning/store/storeSchemaHelpers.ts";
import { GIT_OBJECT_ID_SCHEMA } from "../../records/deliverySchemaHelpers.ts";

const _STARTED_SCHEMA = z.strictObject({ status: z.literal("started") });

/**
 * Address of a pull request on github.com.
 *
 * The repository can have another name than the confirmed one, because GitHub
 * answers with the new name of a repository that was renamed.
 */
export const PULL_REQUEST_URL_SCHEMA = z
  .string()
  .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/);

const _ACTION_SCHEMA = z.enum(["started", "done"]);

/**
 * Strict Zod schema for a version-1 `publication.json` record.
 *
 * Every action is saved as `started` before it runs and as `done` after it. A
 * `started` one may have happened, so Git and GitHub are asked before it is
 * repeated.
 */
export const PUBLICATION_SCHEMA = z
  .strictObject({
    version: z.literal(1),
    /** Digest of the pull request that this record publishes. */
    handoffSha256: SHA256_HEX_SCHEMA,
    /** Hash of everything staged before, except for the confirmed files. */
    otherEntriesSha256: SHA256_HEX_SCHEMA,
    branch: _ACTION_SCHEMA,
    commit: z
      .discriminatedUnion("status", [
        _STARTED_SCHEMA,
        z.strictObject({
          status: z.literal("done"),
          sha: GIT_OBJECT_ID_SCHEMA,
        }),
      ])
      .optional(),
    push: _ACTION_SCHEMA.optional(),
    pullRequest: z
      .discriminatedUnion("status", [
        _STARTED_SCHEMA,
        z.strictObject({
          status: z.literal("done"),
          url: PULL_REQUEST_URL_SCHEMA,
        }),
      ])
      .optional(),
  })
  .refine(
    ({ branch, commit, push, pullRequest }) => {
      return (
        (commit === undefined || branch === "done") &&
        (push === undefined || commit?.status === "done") &&
        (pullRequest === undefined || push === "done")
      );
    },
    { message: "An action can only follow one that is done." },
  );
