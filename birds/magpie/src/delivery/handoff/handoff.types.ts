import type { z } from "zod";
import type { Offer } from "../records/delivery.types.ts";
import type { HANDOFF_SCHEMA } from "./handoffSchemas.ts";

/** The exact pull request that a person confirms by its digest. */
export type Handoff = z.infer<typeof HANDOFF_SCHEMA>;

/** What is known about the repository without asking the network. */
export type GitHubContext = {
  hasRepository: boolean;
  /** Checked-out branch. It is missing while `HEAD` is detached. */
  branch?: string;
  /** Commit of `HEAD`. It is missing before the first commit. */
  head?: string;
  /** Name of the chosen remote, even if it is not on GitHub. */
  remote?: string;
  /** `owner/name` on GitHub. */
  repository?: string;
  /** Where a push goes, if that is not simply `repository`. */
  pushAddress?: string;
  /** Whether every push goes to other GitHub repositories, such as a fork. */
  isPushedToFork?: boolean;
  /** Branch to merge into. It is missing unless the remote's copy is known. */
  base?: string;
  /** First lines of the commits that `HEAD` has and the base does not. */
  aheadSubjects: string[];
  hasGh: boolean;
};

/** What a commit of the build's work would hold and leave out. */
export type HandoffFiles = Pick<
  Handoff,
  "files" | "leftOutPaths" | "mixedPaths"
>;

/** What can be offered now, with the pull request unless it is `none`. */
export type PreparedHandoff = { offer: Offer; handoff?: Handoff };

/** A saved pull request and the digest of its exact bytes. */
export type SavedHandoff = { handoff: Handoff; sha256: string };
