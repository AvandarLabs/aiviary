import { constants as fsConstants } from "node:fs";
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect } from "vitest";
import {
  makeSha256HexFromContent,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../guards/checkpoint/capture.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import type { RecordIo } from "../../../privateRecords/privateRecords.types.ts";
import { createWorkspaceBuild } from "../../__tests__/deliveryTestHelpers.ts";
import type { PendingUndo, TreeState } from "../../records/delivery.types.ts";
import { createBuild } from "../../store/storeHelpers/storeHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import type { UndoResult } from "../undo.types.ts";
import { undoFix } from "../undoFix.ts";

/** A project whose files a rejected fix has changed. */
export type RejectedFix = {
  root: string;
  cwd: string;
  scope: WorkspaceScope;
  pending: PendingUndo;
  /** The real checkpoint snapshot from before the fix. */
  snapshotDirectory: string;
  /** Where the undo must keep the versions that the fix left. */
  copiesDirectory: string;
  undo: (io?: RecordIo) => Promise<UndoResult>;
};

type RejectedFixOptions = {
  git?: boolean;
  /** Files before the fix, by path. `src/date.ts` always exists. */
  files?: Readonly<Record<string, string>>;
  /** Adds what is not a plain file, such as a link, before the snapshot. */
  prepare?: (cwd: string) => Promise<void>;
  /** Files that a person has not committed, by path. */
  uncommittedFiles?: Readonly<Record<string, string>>;
  /** Files that an earlier scan listed, and that Git ignored after it. */
  ignoredFiles?: Readonly<Record<string, string>>;
  /** Rule files that ignore them. Defaults to one line for each file. */
  ignoreRules?: Readonly<Record<string, string>>;
  /** What the fix does. Defaults to one change of every kind. */
  applyFix?: (cwd: string) => Promise<void>;
};

const _DEFAULT_FILES = {
  "src/keep.ts": "keep\n",
  "src/old.ts": "old\n",
  "src/run.sh": "echo hi\n",
};

/** Writes files by their path in a folder. */
export async function writeFiles(
  options: Readonly<{ cwd: string; files: Readonly<Record<string, string>> }>,
): Promise<void> {
  const { cwd, files } = options;
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), content);
  }
}

/** Changes, deletes, and adds files, and makes one executable. */
async function _applyDefaultFix(cwd: string): Promise<void> {
  await writeFiles({
    cwd,
    files: {
      "src/date.ts": "return undefined\n",
      "src/new.ts": "new\n",
      "lib/deep/added.ts": "added\n",
    },
  });
  await chmod(join(cwd, "src/run.sh"), 0o755);
  await rm(join(cwd, "src/old.ts"));
}

/**
 * Writes files, scans them, and only then has Git ignore them.
 *
 * Returns that scan, which the later ones start from.
 */
async function _ignoreAfterScan(
  options: Readonly<{
    scope: WorkspaceScope;
    files: Readonly<Record<string, string>>;
    rules?: Readonly<Record<string, string>>;
  }>,
): Promise<TreeState> {
  const { scope, files, rules } = options;
  await writeFiles({ cwd: scope.cwd, files });
  const scannedFiles = await captureTreeState({ scope });
  const paths = Object.keys(files);
  if (paths.length > 0) {
    const lines = paths.map((path) => {
      return `/${path}\n`;
    });
    await writeFiles({
      cwd: scope.cwd,
      files: rules ?? { ".gitignore": lines.join("") },
    });
  }
  return scannedFiles;
}

/** Writes the files from before the build, and commits them with `git`. */
async function _writeFirstFiles(
  options: Readonly<
    Pick<RejectedFixOptions, "prepare" | "git"> & {
      cwd: string;
      files: Readonly<Record<string, string>>;
    }
  >,
): Promise<void> {
  const { cwd, files, prepare, git } = options;
  await writeFiles({ cwd, files });
  await prepare?.(cwd);
  if (git === true) {
    await runCheckpointGit({ repositoryDirectory: cwd, args: ["add", "."] });
    await runCheckpointGit({
      repositoryDirectory: cwd,
      args: ["commit", "-m", "files"],
    });
  }
}

/** Takes a real snapshot of a project, and returns its folder. */
async function _captureSnapshot(
  options: Readonly<{ cwd: string; home: string }>,
): Promise<string> {
  const { cwd, home } = options;
  const launchRoot = join(home, "launch-0123456789abcdef");
  for (const name of ["package", "home", "tmp"]) {
    await mkdir(join(launchRoot, name), { recursive: true });
  }
  const { directory } = await capture(
    await createWorkspace({ cwd, packageDir: join(launchRoot, "package") }),
  );
  return directory;
}

/** Creates a project, a real snapshot of it, and a fix that must be undone. */
export async function createRejectedFix(
  options: Readonly<RejectedFixOptions> = {},
): Promise<RejectedFix> {
  const {
    git,
    files = _DEFAULT_FILES,
    prepare,
    uncommittedFiles = {},
    ignoredFiles = {},
    ignoreRules,
    applyFix = _applyDefaultFix,
  } = options;
  const { root, cwd, home, scope } = await createPlanHarness({ git });
  await _writeFirstFiles({ cwd, files, prepare, git });
  await writeFiles({ cwd, files: uncommittedFiles });
  const scannedFiles = await _ignoreAfterScan({
    scope,
    files: ignoredFiles,
    rules: ignoreRules,
  });
  const { record } = await createBuild({
    scope,
    build: createWorkspaceBuild({ scope }),
  });
  const directory = await _captureSnapshot({ cwd, home });
  const before = await captureTreeState({ scope, retained: scannedFiles });
  await applyFix(cwd);
  const pending: PendingUndo = {
    findingId: "R1F2",
    guardRunId: basename(directory).slice("run-".length),
    before,
    after: await captureTreeState({ scope, retained: before }),
  };
  return {
    root,
    cwd,
    scope,
    pending,
    snapshotDirectory: directory,
    copiesDirectory: join(home, "builds", record.buildId, "undone", "R1F2"),
    undo: (io) => {
      return undoFix({ scope, buildId: record.buildId, pending, io });
    },
  };
}

/** One change that an undo makes to the disk. */
export type IoStep = {
  kind: "open" | "write" | "sync" | "mkdir" | "rename" | "unlink" | "rmdir";
  /** The changed path. For a rename it is the new one. */
  path: string;
};

/** Reports what is done with an open file. A failed write is cut in half. */
function _observeHandle(
  options: Readonly<{
    handle: FileHandle;
    path: string;
    onStep: (step: IoStep) => Promise<void> | void;
  }>,
): FileHandle {
  const { handle, path, onStep } = options;
  const write = handle.write.bind(handle);
  const sync = handle.sync.bind(handle);
  return Object.assign(handle, {
    write: async (bytes: Buffer, offset: number, length: number) => {
      try {
        await onStep({ kind: "write", path });
      } catch (error: unknown) {
        await write(bytes, offset, Math.floor(length / 2));
        throw error;
      }
      return write(bytes, offset, length);
    },
    sync: async () => {
      await onStep({ kind: "sync", path });
      return sync();
    },
  });
}

/** Creates file functions that call `onStep` before each change on the disk. */
export function createObservedIo(
  onStep: (step: IoStep) => Promise<void> | void,
): RecordIo {
  const io = {
    open: async (path: string, flags: number, mode?: number) => {
      if ((flags & fsConstants.O_CREAT) === 0) {
        return open(path, flags, mode);
      }
      await onStep({ kind: "open", path });
      const handle = await open(path, flags, mode);
      return _observeHandle({ handle, path, onStep });
    },
    mkdir: async (path: string, options?: { mode: number }) => {
      await onStep({ kind: "mkdir", path });
      return mkdir(path, options);
    },
    rename: async (from: string, to: string) => {
      await onStep({ kind: "rename", path: to });
      return rename(from, to);
    },
    unlink: async (path: string) => {
      await onStep({ kind: "unlink", path });
      return unlink(path);
    },
    rmdir: async (path: string) => {
      await onStep({ kind: "rmdir", path });
      return rmdir(path);
    },
  };
  return io as RecordIo;
}

/** Lists the files under a folder, by path, with their content. */
export async function readFolder(
  folder: string,
): Promise<Record<string, string>> {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries.filter((entry) => {
    return entry.isFile();
  });
  return Object.fromEntries(
    await Promise.all(
      files.map(async (entry) => {
        const filePath = join(entry.parentPath, entry.name);
        const content = await readFile(filePath, "utf8");
        return [filePath.slice(folder.length + 1), content] as const;
      }),
    ),
  );
}

/** Reads one file's hash, or `undefined` if there is no such file. */
async function _readHash(filePath: string): Promise<string | undefined> {
  return readFile(filePath).then(makeSha256HexFromContent, () => {
    return undefined;
  });
}

/**
 * Requires that both versions of every file still exist.
 *
 * The older one is in the project or the snapshot. The fix's version is in the
 * project or the private copies, or in the snapshot if the fix kept the file.
 */
export async function expectNothingLost(
  fix: Readonly<RejectedFix>,
): Promise<void> {
  const { cwd, pending, snapshotDirectory, copiesDirectory } = fix;
  const storedHashes = Object.values(
    await readFolder(join(snapshotDirectory, "files")),
  ).map(makeSha256HexFromContent);
  for (const { path, sha256 } of pending.before.files) {
    const projectHash = await _readHash(join(cwd, path));
    expect([projectHash, ...storedHashes], path).toContain(sha256);
  }
  for (const { path, sha256 } of pending.after.files) {
    const hashes = [
      await _readHash(join(cwd, path)),
      await _readHash(join(copiesDirectory, "files", path)),
    ];
    expect([...hashes, ...storedHashes], path).toContain(sha256);
  }
}

/** Requires that the undo succeeded and that only the older files are left. */
export async function expectUndone(
  options: Readonly<{ fix: Readonly<RejectedFix>; result: UndoResult }>,
): Promise<void> {
  const { fix, result } = options;
  const { scope, pending, copiesDirectory } = fix;
  expect(result).toEqual({ ok: true, copiesDirectory });
  expect(await captureTreeState({ scope, retained: pending.before })).toEqual(
    pending.before,
  );
  await expectNothingLost(fix);
}

/** Requires that the undo stopped, and returns what it said. */
export async function expectStopped(
  options: Readonly<{ fix: Readonly<RejectedFix>; result: UndoResult }>,
): Promise<{ reason: string; steps: string }> {
  const { fix, result } = options;
  if (result.ok) {
    throw new Error("The undo did not stop.");
  }
  const { reason, manualSteps } = result;
  const steps = manualSteps.join("\n");
  expect(steps).toContain(fix.snapshotDirectory);
  await expectNothingLost(fix);
  return { reason, steps };
}
