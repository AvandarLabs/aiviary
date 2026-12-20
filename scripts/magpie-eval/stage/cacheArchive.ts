import { execFile } from "node:child_process";
import { posix } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TAR_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ALLOWED_TAR_ENTRY_TYPES = new Set(["-", "d", "l", "h"]);
const UV_ARCHIVE_PYTHON_MEMBER_RE =
  /^archive-v\d+\/[^/]+\/bin\/python(?:\d+(?:\.\d+)*t?)?$/;
const PYTHON_BIN_NAME_RE = /^python(?:\d+(?:\.\d+)*t?)?$/;

/** Options accepted by `assertSafeSymlinkTarget`. */
export type SafeSymlinkOptions = {
  memberNormalized: string;
  linkTarget: string;
  label: string;
  allowHostUvPythonSymlinks: boolean;
};

type ValidateVerboseTarEntryOptions = {
  rawMember: string;
  verboseLine: string;
  symlinkPaths: Set<string>;
  label: string;
  allowHostUvPythonSymlinks: boolean;
};

type ExtractTarLinkTargetOptions = {
  verboseLine: string;
  marker: string;
  kind: "symlink" | "hardlink";
  label: string;
};

/** Options accepted by `inspectTarArchiveSafety`. */
export type InspectTarArchiveOptions = {
  archivePath: string;
  gzip: boolean;
  label: string;
  allowHostUvPythonSymlinks: boolean;
};

/** Normalizes and validates one relative archive member path. */
function _normalizeSafeArchiveMember(rawPath: string, label: string): string {
  if (
    rawPath === "" ||
    rawPath.includes("\0") ||
    rawPath.includes("\r") ||
    rawPath.includes("\\")
  ) {
    throw new Error(`Unsafe archive member path in ${label}.`);
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`Refusing absolute archive member path in ${label}.`);
  }
  const segments = rawPath.split("/").filter((segment) => {
    return segment !== "";
  });
  if (segments.includes("..")) {
    throw new Error(`Refusing archive path traversal in ${label}.`);
  }
  const cleaned = segments.filter((segment) => {
    return segment !== ".";
  });
  return cleaned.join("/");
}

/** Returns true iff a uv-tools symlink targets a normalized Python binary. */
function _isAllowedHostUvPythonSymlink(
  memberNormalized: string,
  linkTarget: string,
): boolean {
  if (!UV_ARCHIVE_PYTHON_MEMBER_RE.test(memberNormalized)) {
    return false;
  }
  if (!linkTarget.startsWith("/") || linkTarget.endsWith("/")) {
    return false;
  }
  if (posix.normalize(linkTarget) !== linkTarget) {
    return false;
  }
  return PYTHON_BIN_NAME_RE.test(posix.basename(linkTarget));
}

/** Rejects unsafe symlink targets; allows scoped uv host Python links only. */
export function assertSafeSymlinkTarget(
  options: Readonly<SafeSymlinkOptions>,
): void {
  const { memberNormalized, linkTarget, label, allowHostUvPythonSymlinks } =
    options;
  if (
    linkTarget === "" ||
    linkTarget.includes("\0") ||
    linkTarget.includes("\r") ||
    linkTarget.includes("\\")
  ) {
    throw new Error(`Refusing unsafe symlink escape in ${label}.`);
  }
  if (linkTarget.startsWith("/")) {
    if (
      allowHostUvPythonSymlinks &&
      _isAllowedHostUvPythonSymlink(memberNormalized, linkTarget)
    ) {
      return;
    }
    throw new Error(`Refusing unsafe symlink escape in ${label}.`);
  }
  const parentDir =
    memberNormalized === "" ? "." : posix.dirname(memberNormalized);
  const resolvedTarget = posix.normalize(posix.join(parentDir, linkTarget));
  if (
    resolvedTarget === ".." ||
    resolvedTarget.startsWith("../") ||
    resolvedTarget.startsWith("/")
  ) {
    throw new Error(`Refusing symlink traversal escape in ${label}.`);
  }
}

/** Checks `normalized` neither overwrites nor traverses a prior symlink. */
function _assertNoSymlinkAncestor(
  normalized: string,
  symlinkPaths: ReadonlySet<string>,
  label: string,
): void {
  if (symlinkPaths.has(normalized)) {
    throw new Error(`Refusing archive member overwriting symlink in ${label}.`);
  }
  const parts = normalized.split("/");
  parts.slice(0, -1).forEach((_segment, index) => {
    const prefix = parts.slice(0, index + 1).join("/");
    if (symlinkPaths.has(prefix)) {
      throw new Error(
        `Refusing archive member traversing symlink in ${label}.`,
      );
    }
  });
}

/** Extracts a symlink or hardlink target from one `tar -tvf` entry line. */
function _extractTarLinkTarget(
  options: Readonly<ExtractTarLinkTargetOptions>,
): string {
  const markerIndex = options.verboseLine.indexOf(options.marker);
  if (markerIndex === -1) {
    throw new Error(
      `Unable to verify ${options.kind} target in ${options.label}.`,
    );
  }
  return options.verboseLine.slice(markerIndex + options.marker.length);
}

/** Validates one `tar -tvf` entry line against its corresponding `-tf` path. */
function _validateVerboseTarEntry(
  options: Readonly<ValidateVerboseTarEntryOptions>,
): void {
  const { rawMember, verboseLine, symlinkPaths, label } = options;
  const normalized = _normalizeSafeArchiveMember(rawMember, label);
  const entryType = verboseLine.charAt(0);
  if (!ALLOWED_TAR_ENTRY_TYPES.has(entryType)) {
    throw new Error(`Refusing unsupported tar entry type in ${label}.`);
  }
  if (normalized !== "") {
    _assertNoSymlinkAncestor(normalized, symlinkPaths, label);
  }
  if (entryType === "l") {
    const linkTarget = _extractTarLinkTarget({
      verboseLine,
      marker: `${rawMember} -> `,
      kind: "symlink",
      label,
    });
    assertSafeSymlinkTarget({
      memberNormalized: normalized,
      linkTarget,
      label,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
    if (normalized !== "") {
      symlinkPaths.add(normalized);
    }
    return;
  }
  if (entryType === "h") {
    const target = _extractTarLinkTarget({
      verboseLine,
      marker: `${rawMember} link to `,
      kind: "hardlink",
      label,
    });
    const normalizedTarget = _normalizeSafeArchiveMember(target, label);
    if (normalizedTarget !== "") {
      _assertNoSymlinkAncestor(normalizedTarget, symlinkPaths, label);
    }
  }
}

/** Inspects tar entries via `tar -tf` and `tar -tvf` before extraction. */
export async function inspectTarArchiveSafety(
  options: Readonly<InspectTarArchiveOptions>,
): Promise<void> {
  const listFlag = options.gzip ? "-tzf" : "-tf";
  const verboseFlag = options.gzip ? "-tzvf" : "-tvf";
  const [listOut, verboseOut] = await Promise.all([
    execFileAsync("tar", [listFlag, options.archivePath], {
      maxBuffer: TAR_MAX_BUFFER_BYTES,
    }),
    execFileAsync("tar", [verboseFlag, options.archivePath], {
      maxBuffer: TAR_MAX_BUFFER_BYTES,
    }),
  ]);
  const memberLines = listOut.stdout.split("\n").filter((line) => {
    return line !== "";
  });
  const verboseLines = verboseOut.stdout.split("\n").filter((line) => {
    return line !== "";
  });
  if (memberLines.length !== verboseLines.length) {
    throw new Error(
      `Tar entry count mismatch while inspecting ${options.label}.`,
    );
  }
  const symlinkPaths = new Set<string>();
  memberLines.forEach((rawMember, index) => {
    _validateVerboseTarEntry({
      rawMember,
      verboseLine: verboseLines[index]!,
      symlinkPaths,
      label: options.label,
      allowHostUvPythonSymlinks: options.allowHostUvPythonSymlinks,
    });
  });
}
