import type { z } from "zod";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { Handoff } from "../handoff/handoff.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import type { PUBLICATION_SCHEMA } from "./publicationSchemas/publicationSchemas.ts";

/** How far a confirmed pull request got. */
export type Publication = z.infer<typeof PUBLICATION_SCHEMA>;

/** Everything that one publication works with. */
export type PublishContext = {
  scope: WorkspaceScope;
  /** Root of the repository, which can lie above the workspace. */
  topLevel: string;
  /** The person's own environment. */
  env: Readonly<Record<string, string | undefined>>;
  /** Absolute paths of the two commands that may change something. */
  tools: { git: string; gh: string };
  build: Readonly<BuildRecord>;
  /** The exact pull request that the person confirmed. */
  handoff: Readonly<Handoff>;
  handoffSha256: string;
  /** Whether Git, `gh`, a hook, or a signing tool can ask the person. */
  isInteractive: boolean;
  /** Aborts when the person interrupts. No action is cut off by it. */
  signal: AbortSignal;
  report: (message: string) => void;
};
