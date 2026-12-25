import { execFile } from "node:child_process";
import { dirname } from "node:path";
import {
  decodeStrictUtf8Bytes,
  makeSanitizedGitEnvironment,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/gitSubprocessHelpers.ts";

/** Names of the two private files that Git compares. */
export const DIFF_SIDE_NAMES = { before: "before", after: "after" } as const;

const _TIMEOUT_MS = 30_000;

/** Room for the header lines that Git writes above the first hunk. */
const _MAX_HEADER_BYTES = 4 * 1024;

const _DIFF_ARGUMENTS: readonly string[] = [
  "diff",
  "--no-index",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "-U3",
  "--",
  DIFF_SIDE_NAMES.before,
  DIFF_SIDE_NAMES.after,
];

/** How Git compared two files. Equal files have empty `hunks`. */
export type HunksResult =
  | { kind: "compared"; hunks: string }
  | { kind: "binary" | "too-large" | "unavailable" };

/** Cuts off Git's header, which names the private files. */
function _createHunksResult(output: Buffer): HunksResult {
  if (output.byteLength === 0) {
    return { kind: "compared", hunks: "" };
  }
  try {
    const text = decodeStrictUtf8Bytes(output);
    const hunkIndex = text.indexOf("\n@@ ");
    return hunkIndex === -1
      ? { kind: "binary" }
      : { kind: "compared", hunks: text.slice(hunkIndex + 1) };
  } catch {
    return { kind: "binary" };
  }
}

/**
 * Compares the two private files in a folder with Git.
 *
 * No setting of the person, the project, or a repository above the folder
 * applies. Git exits 1 if the files differ, and also if it cannot read them,
 * but then it prints nothing.
 */
export async function compareDiffSides(
  options: Readonly<{ folder: string; maxBytes: number }>,
): Promise<HunksResult> {
  const { folder, maxBytes } = options;
  return new Promise((resolve) => {
    execFile(
      "git",
      [..._DIFF_ARGUMENTS],
      {
        cwd: folder,
        env: {
          ...makeSanitizedGitEnvironment(),
          GIT_CEILING_DIRECTORIES: dirname(folder),
        },
        timeout: _TIMEOUT_MS,
        maxBuffer: maxBytes + _MAX_HEADER_BYTES,
        encoding: "buffer",
      },
      (error, stdout) => {
        const isDifferent = error?.code === 1 && stdout.byteLength > 0;
        if (error === null || isDifferent) {
          resolve(_createHunksResult(stdout));
          return;
        }
        const isTooLarge =
          "code" in error &&
          String(error.code) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({ kind: isTooLarge ? "too-large" : "unavailable" });
      },
    );
  });
}
