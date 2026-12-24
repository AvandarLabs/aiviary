import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { lstat, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { runCheckpointGit } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  waitForProbeEvent,
  waitForWatchQuiet,
} from "../cliPlanningSafetyWatchQuietHelpers/cliPlanningSafetyWatchQuietHelpers.ts";
import { WATCH_PROBE_FILENAME } from "../cliPlanningSafetyFixtures.ts";
import type {
  FixtureTreeSnapshot,
  FixtureWatcher,
  TreeEntrySnapshot,
  WatchEventRecord,
} from "../cliPlanningSafety.types.ts";

/** Sleeps for `delayMs` milliseconds. */
export function sleep(delayMs: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, delayMs);
  });
}

/** Computes SHA-256 hex digest of UTF-8 text or raw bytes. */
export function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Captures one filesystem entry snapshot without following symlinks. */
async function _captureSingleEntry(
  fullPath: string,
): Promise<TreeEntrySnapshot> {
  const info = await lstat(fullPath, { bigint: true });
  const base = {
    mode: Number(info.mode & 0o777n),
    ino: info.ino.toString(10),
    mtimeNs: info.mtimeNs.toString(10),
    ctimeNs: info.ctimeNs.toString(10),
  };
  if (info.isSymbolicLink()) {
    return { kind: "symlink", ...base };
  }
  if (info.isDirectory()) {
    return { kind: "dir", ...base };
  }
  if (info.isFile()) {
    return {
      kind: "file",
      ...base,
      sha256: sha256(await readFile(fullPath)),
    };
  }
  return { kind: "other", ...base };
}

/** Recursively captures bytes, modes, identities, and timestamps in `dir`. */
async function _captureTreeEntries(
  options: Readonly<{
    directory: string;
    prefix: string;
    entries: Record<string, TreeEntrySnapshot>;
  }>,
): Promise<void> {
  const { directory, prefix, entries } = options;
  const dirEntries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) => {
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    },
  );
  await dirEntries.reduce<Promise<void>>(async (chain, entry) => {
    await chain;
    const fullPath = join(directory, entry.name);
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const snapshot = await _captureSingleEntry(fullPath);
    entries[relativePath] = snapshot;
    if (snapshot.kind === "dir") {
      await _captureTreeEntries({
        directory: fullPath,
        prefix: relativePath,
        entries,
      });
    }
  }, Promise.resolve());
}

/** Takes an independent snapshot of workspace bytes, modes, index, and refs. */
export async function snapshotWorkspace(
  options: Readonly<{ projectDir: string; isGit: boolean }>,
): Promise<FixtureTreeSnapshot> {
  const entries: Record<string, TreeEntrySnapshot> = {};
  await _captureTreeEntries({
    directory: options.projectDir,
    prefix: "",
    entries,
  });
  if (!options.isGit) {
    return { entries };
  }
  const gitHead = await runCheckpointGit({
    repositoryDirectory: options.projectDir,
    args: [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "rev-parse",
      "HEAD",
    ],
  });
  const gitStatus = await runCheckpointGit({
    repositoryDirectory: options.projectDir,
    args: [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "--ignored",
    ],
  });
  return { entries, gitHead, gitStatus };
}

/** Collects every directory path under `directory` (including `.git`). */
async function _collectWatchDirectories(
  options: Readonly<{ directory: string; targets: string[] }>,
): Promise<void> {
  options.targets.push(options.directory);
  const dirEntries = await readdir(options.directory, { withFileTypes: true });
  await dirEntries.reduce<Promise<void>>(async (chain, entry) => {
    await chain;
    const fullPath = join(options.directory, entry.name);
    const info = await lstat(fullPath);
    if (!info.isSymbolicLink() && info.isDirectory()) {
      await _collectWatchDirectories({
        directory: fullPath,
        targets: options.targets,
      });
    }
  }, Promise.resolve());
}

/** Removes the probe and drains watcher events before measurement. */
async function _removeProbeAndWaitForQuiet(
  options: Readonly<{
    probePath: string;
    getProbeCount: () => number;
    registerWake: (wake: () => void) => () => void;
  }>,
): Promise<void> {
  const countBeforeUnlink = options.getProbeCount();
  await unlink(options.probePath).catch(() => {
    return undefined;
  });
  await waitForProbeEvent({
    isSatisfied: () => {
      return options.getProbeCount() > countBeforeUnlink;
    },
    registerWake: options.registerWake,
    timeoutMs: 2_000,
  }).catch(() => {
    return undefined;
  });
  await waitForWatchQuiet({
    registerWake: options.registerWake,
    quietMs: 100,
    timeoutMs: 2_000,
  });
}

/** Runs an event-driven positive control probe on `projectDir` watchers. */
async function _verifyWatchPositiveControl(
  options: Readonly<{
    projectDir: string;
    getProbeCount: () => number;
    registerWake: (wake: () => void) => () => void;
  }>,
): Promise<void> {
  const probePath = join(options.projectDir, WATCH_PROBE_FILENAME);
  const countBeforeCreate = options.getProbeCount();
  const controller = new AbortController();
  const eventObserved = waitForProbeEvent({
    isSatisfied: () => {
      return options.getProbeCount() > countBeforeCreate;
    },
    registerWake: options.registerWake,
    timeoutMs: 2_000,
    signal: controller.signal,
  });
  void eventObserved.catch(() => {
    return undefined;
  });
  const writeUntilObserved = async (): Promise<void> => {
    await writeFile(probePath, "probe\n", "utf8");
    await Promise.race([eventObserved, sleep(50)]);
    if (options.getProbeCount() === countBeforeCreate) {
      await writeUntilObserved();
    }
  };
  try {
    await writeUntilObserved();
  } finally {
    controller.abort();
    await _removeProbeAndWaitForQuiet({ ...options, probePath });
  }
}

type WatchHandlesState = {
  getProbeCount: () => number;
  registerWake: (wake: () => void) => () => void;
  startMeasuring: () => void;
  getEvents: () => WatchEventRecord[];
  closeAll: () => void;
};

/** Creates the measurement callback used by fixture directory watchers. */
export function createMeasuredWatchCallback(
  options: Readonly<{ target: string; events: WatchEventRecord[] }>,
): (eventType: string, filename: string | Buffer | null) => void {
  const { target, events } = options;
  return (eventType, filename) => {
    events.push({
      target,
      eventType,
      filename: typeof filename === "string" ? filename : undefined,
    });
  };
}

/** Attaches non-persistent `fs.watch` handles across every directory target. */
function _createDirectoryWatchHandles(
  targets: readonly string[],
): WatchHandlesState {
  const measuredEvents: WatchEventRecord[] = [];
  const wakeListeners = new Set<() => void>();
  let probeEventCount = 0;
  let isMeasuring = false;
  const watchers = targets.map((targetPath) => {
    const record = createMeasuredWatchCallback({
      target: targetPath,
      events: measuredEvents,
    });
    return watch(targetPath, { persistent: false }, (eventType, filename) => {
      if (isMeasuring) {
        record(eventType, filename);
      } else {
        probeEventCount += 1;
        wakeListeners.forEach((wake) => {
          wake();
        });
      }
    });
  });
  return {
    getProbeCount: () => {
      return probeEventCount;
    },
    registerWake: (wake) => {
      wakeListeners.add(wake);
      return () => {
        wakeListeners.delete(wake);
      };
    },
    startMeasuring: () => {
      isMeasuring = true;
    },
    getEvents: () => {
      return [...measuredEvents];
    },
    closeAll: () => {
      watchers.forEach((watcher) => {
        watcher.close();
      });
    },
  };
}

/** Watches fixture directories (including `.git`) with a verified probe. */
export async function startVerifiedFixtureWatcher(
  projectDir: string,
): Promise<FixtureWatcher> {
  const targets: string[] = [];
  await _collectWatchDirectories({ directory: projectDir, targets });
  const handles = _createDirectoryWatchHandles(targets);
  try {
    await _verifyWatchPositiveControl({
      projectDir,
      getProbeCount: handles.getProbeCount,
      registerWake: handles.registerWake,
    });
    expect(handles.getProbeCount()).toBeGreaterThan(0);
    handles.startMeasuring();
  } catch (error: unknown) {
    handles.closeAll();
    throw error;
  }
  return { getEvents: handles.getEvents, close: handles.closeAll };
}
