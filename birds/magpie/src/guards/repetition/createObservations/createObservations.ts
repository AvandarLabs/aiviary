import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { detectCaseInsensitive } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  findPiReadCandidateFromPath,
  normalizePiFilePath,
} from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  AdmittedFileTarget,
  Workspace,
} from "../../safety/safety.types.ts";
import { makeWorkspacePathFromInput } from "../../safety/workspacePathHelpers/workspacePathHelpers.ts";

/** Session entry customType used for log-only guard observations. */
export const GUARD_OBSERVATION_ENTRY_TYPE = "magpie-guards";

/** Event kinds emitted by log-only editing habit observations. */
export type GuardObservationKind = "rewrite" | "unread-edit";

/** Metadata-only payload recorded via `pi.appendEntry`. */
export type GuardObservationEntry = {
  kind: GuardObservationKind;
  count: number;
};

/** Options for creating per-run file read and edit habit observations. */
export type CreateObservationsOptions = {
  pi: Pick<ExtensionAPI, "appendEntry">;
  cwd: string;
  homeDir?: string;
  workspace?: Workspace;
};

/** Options passed to `observations.admit` for an admitted tool call. */
export type ObserveAdmissionOptions = {
  event: ToolCallEvent;
  target?: AdmittedFileTarget;
};

/** Per-run observer tracking stock file reads and shadow edit habits. */
export type GuardObservations = {
  read: (event: Readonly<ToolResultEvent>) => Promise<void>;
  admit: (options: Readonly<ObserveAdmissionOptions>) => void;
};

type ObservedReadFile = {
  canonicalPath: string;
  isCaseInsensitive: boolean;
};

type ClassifyAdmissionOptions = {
  event: ToolCallEvent;
  target?: AdmittedFileTarget;
  readExactPaths: ReadonlySet<string>;
  readCaseInsensitivePaths: ReadonlySet<string>;
};

const _READ_TOOL_RESULT_SCHEMA = z.looseObject({
  toolName: z.literal("read"),
  isError: z.boolean(),
  input: z.looseObject({
    path: z.string().min(1),
  }),
  details: z.unknown().optional(),
});

const _READ_DIR_REDIRECT_DETAILS_SCHEMA = z.looseObject({
  readDirRedirect: z.unknown(),
});

const _ADMIT_TOOL_CALL_SCHEMA = z.looseObject({
  toolName: z.string(),
});

const _ADMIT_TARGET_SCHEMA = z.object({
  path: z.string().min(1),
  exists: z.boolean(),
});

/** Finds a stock `read` target through the shared workspace path walker. */
async function _findReadWithWorkspace(
  options: Readonly<{ workspace: Workspace; rawPath: string }>,
): Promise<ObservedReadFile | undefined> {
  const walked = await makeWorkspacePathFromInput({
    workspace: options.workspace,
    rawPath: options.rawPath,
    mode: "pi-read",
  });
  if (!walked.ok || !walked.target.exists || !walked.target.isFile) {
    return undefined;
  }
  return {
    canonicalPath: walked.target.canonicalPath,
    isCaseInsensitive: walked.target.isCaseInsensitive,
  };
}

/** Finds a stock `read` target against `cwd` and `homeDir`. */
async function _findReadFromCwd(
  options: Readonly<{ cwd: string; homeDir: string; rawPath: string }>,
): Promise<ObservedReadFile | undefined> {
  if (options.cwd === "" || options.cwd.includes("\0")) {
    return undefined;
  }
  const normalized = normalizePiFilePath({
    rawPath: options.rawPath,
    homeDir: options.homeDir,
  });
  if (!normalized.ok) {
    return undefined;
  }
  const absoluteInput = isAbsolute(normalized.value)
    ? resolve(normalized.value)
    : resolve(options.cwd, normalized.value);
  const candidatePath = await findPiReadCandidateFromPath(absoluteInput);
  const canonicalPath = await realpath(candidatePath);
  const fileStats = await lstat(canonicalPath);
  if (!fileStats.isFile()) {
    return undefined;
  }
  const isCaseInsensitive = await detectCaseInsensitive(dirname(canonicalPath));
  return { canonicalPath, isCaseInsensitive };
}

/** Finds a canonical regular file path for a successful stock `read`. */
async function _findReadCanonicalFile(
  options: Readonly<{
    config: CreateObservationsOptions;
    rawPath: string;
  }>,
): Promise<ObservedReadFile | undefined> {
  const { workspace, cwd, homeDir = homedir() } = options.config;
  if (workspace !== undefined) {
    return _findReadWithWorkspace({ workspace, rawPath: options.rawPath });
  }
  return _findReadFromCwd({
    cwd,
    homeDir,
    rawPath: options.rawPath,
  });
}

/** Validates a stock `read` result and finds its canonical regular file. */
async function _extractObservedReadFile(
  options: Readonly<{
    config: CreateObservationsOptions;
    event: ToolResultEvent;
  }>,
): Promise<ObservedReadFile | undefined> {
  const parsed = _READ_TOOL_RESULT_SCHEMA.safeParse(options.event);
  if (!parsed.success || parsed.data.isError) {
    return undefined;
  }
  const parsedDetails = _READ_DIR_REDIRECT_DETAILS_SCHEMA.safeParse(
    parsed.data.details,
  );
  if (
    parsedDetails.success &&
    parsedDetails.data.readDirRedirect !== undefined
  ) {
    return undefined;
  }
  return _findReadCanonicalFile({
    config: options.config,
    rawPath: parsed.data.input.path,
  });
}

/** Classifies an admitted tool call as a shadow observation kind or none. */
function _classifyAdmittedObservation(
  options: Readonly<ClassifyAdmissionOptions>,
): GuardObservationKind | undefined {
  const parsedEvent = _ADMIT_TOOL_CALL_SCHEMA.safeParse(options.event);
  const parsedTarget = _ADMIT_TARGET_SCHEMA.safeParse(options.target);
  if (!parsedEvent.success || !parsedTarget.success) {
    return undefined;
  }
  const { toolName } = parsedEvent.data;
  const { path: canonicalPath, exists } = parsedTarget.data;
  if (toolName === "write" && exists) {
    return "rewrite";
  }
  if (toolName !== "edit") {
    return undefined;
  }
  const hasPriorRead =
    options.readExactPaths.has(canonicalPath) ||
    options.readCaseInsensitivePaths.has(canonicalPath.toLowerCase());
  return hasPriorRead ? undefined : "unread-edit";
}

/** Appends a metadata-only observation entry, swallowing logger errors. */
function _appendObservationEntry(
  options: Readonly<{
    pi: Pick<ExtensionAPI, "appendEntry">;
    entry: GuardObservationEntry;
  }>,
): void {
  try {
    options.pi.appendEntry(GUARD_OBSERVATION_ENTRY_TYPE, {
      kind: options.entry.kind,
      count: options.entry.count,
    });
  } catch {
    // Observation logging failure must never alter execution.
  }
}

/**
 * Creates a per-run observer that credits successful stock regular-file reads
 * and emits log-only `rewrite` and `unread-edit` counters via `pi.appendEntry`.
 *
 * Called by `createRun` so `bindGuards` can record shadow edit telemetry
 * without blocking or altering tool execution.
 */
export function createObservations(
  options: Readonly<CreateObservationsOptions>,
): GuardObservations {
  const readExactPaths = new Set<string>();
  const readCaseInsensitivePaths = new Set<string>();
  const counts: Record<GuardObservationKind, number> = {
    rewrite: 0,
    "unread-edit": 0,
  };

  return {
    read: async (event: Readonly<ToolResultEvent>): Promise<void> => {
      try {
        const observed = await _extractObservedReadFile({
          config: options,
          event,
        });
        if (observed !== undefined) {
          readExactPaths.add(observed.canonicalPath);
          if (observed.isCaseInsensitive) {
            readCaseInsensitivePaths.add(observed.canonicalPath.toLowerCase());
          }
        }
      } catch {
        // Read observation failures must never reject or alter execution.
      }
    },
    admit: (admissionOptions: Readonly<ObserveAdmissionOptions>): void => {
      try {
        const kind = _classifyAdmittedObservation({
          event: admissionOptions.event,
          target: admissionOptions.target,
          readExactPaths,
          readCaseInsensitivePaths,
        });
        if (kind !== undefined) {
          counts[kind] += 1;
          _appendObservationEntry({
            pi: options.pi,
            entry: { kind, count: counts[kind] },
          });
        }
      } catch {
        // Observation errors must never block or alter execution.
      }
    },
  };
}
