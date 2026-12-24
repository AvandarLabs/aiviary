import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { expect } from "vitest";
import {
  createCheckpointTempFixture,
  type CheckpointTempFixture,
} from "../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../guards/checkpoint/capture.ts";
import { RUN_ENDED_AT } from "../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  encodeLedgerRecordLine,
  type CheckResult,
  type EndRecord,
  type LedgerRecord,
  type ResultRecord,
} from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type {
  Workspace,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { CliFixture } from "../../runtime/__tests__/cliFixture/cliFixture.types.ts";
import { createPlanningScope } from "../workspace/workspaceHelpers.ts";

/** CLI workspaces tracked for cleanup after baseline tests. */
export const baselineCliFixtures: CliFixture[] = [];

/** Extracts the hex run ID from a `.../guards/run-<id>` path. */
export function extractRunId(runDir: string): string {
  const dirName = basename(runDir);
  if (!dirName.startsWith("run-")) {
    throw new Error(`Unexpected guard run directory name: ${dirName}`);
  }
  return dirName.slice("run-".length);
}

/**
 * Captures every file path and raw byte contents inside `directory`
 * recursively.
 */
export async function snapshotDirectoryBytes(
  options: Readonly<{ directory: string; prefix?: string }>,
): Promise<Map<string, Buffer>> {
  const { directory, prefix = "" } = options;
  const entries = (await readdir(directory, { withFileTypes: true })).sort(
    (left, right) => {
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    },
  );
  const snapshot = new Map<string, Buffer>();
  await entries.reduce<Promise<void>>((previous, entry) => {
    return previous.then(async () => {
      const fullPath = join(directory, entry.name);
      const relativePath =
        prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        const nested = await snapshotDirectoryBytes({
          directory: fullPath,
          prefix: relativePath,
        });
        nested.forEach((bytes, nestedKey) => {
          snapshot.set(nestedKey, bytes);
        });
        return;
      }
      if (entry.isFile()) {
        snapshot.set(relativePath, await readFile(fullPath));
      }
    });
  }, Promise.resolve());
  return snapshot;
}

/** Asserts two directory byte snapshots are identical in keys and content. */
export function expectIdenticalDirectoryBytes(
  options: Readonly<{
    before: ReadonlyMap<string, Buffer>;
    after: ReadonlyMap<string, Buffer>;
  }>,
): void {
  expect(Array.from(options.after.keys())).toEqual(
    Array.from(options.before.keys()),
  );
  options.before.forEach((expectedBytes, relativePath) => {
    const actualBytes = options.after.get(relativePath);
    expect(actualBytes?.equals(expectedBytes), relativePath).toBe(true);
  });
}

/**
 * Counts newline-delimited check invocation hits recorded outside the project.
 */
export async function readHitCount(logPath: string): Promise<number> {
  const content = await readFile(logPath, "utf8").catch(() => {
    return "";
  });
  return content.split("\n").filter((line) => {
    return line.length > 0;
  }).length;
}

/**
 * Writes the shared dates fixture file (`src/date.ts` line 1 `return null`).
 */
export async function writeDatesFile(projectDir: string): Promise<string> {
  const srcDir = join(projectDir, "src");
  await mkdir(srcDir, { recursive: true });
  const datePath = join(srcDir, "date.ts");
  await writeFile(datePath, "return null\n", "utf8");
  return datePath;
}

/** Encodes a list of ledger records into raw JSONL bytes. */
export function encodeRecords(records: readonly LedgerRecord[]): Buffer {
  return Buffer.concat(
    records.map((record) => {
      return encodeLedgerRecordLine(record);
    }),
  );
}

/** Converts a `CheckResult` into a version-1 `ResultRecord`. */
export function toResultRecord(result: Readonly<CheckResult>): ResultRecord {
  return {
    version: LEDGER_RECORD_VERSION,
    type: "result",
    ...result,
  };
}

/** Builds a valid `unverified` terminal End record for attempt 0. */
export function makeUnverifiedBaselineEnd(
  reason = "Stopped after baseline before completion.",
): EndRecord {
  return {
    version: LEDGER_RECORD_VERSION,
    type: "end",
    verdict: "unverified",
    reason,
    finalAttempt: 0,
    repairs: 0,
    finalDigest: "unknown",
    endedAt: RUN_ENDED_AT,
  };
}

/**
 * Creates a disposable plain checkpoint fixture with `src/date.ts` and scope.
 */
export async function createBaselineHarness(): Promise<{
  fixture: CheckpointTempFixture;
  datePath: string;
  workspace: Workspace;
  checkpoint: Awaited<ReturnType<typeof capture>>;
  scope: WorkspaceScope;
}> {
  const fixture = await createCheckpointTempFixture();
  const datePath = await writeDatesFile(fixture.cwd);
  const workspace = await createWorkspace({
    cwd: fixture.cwd,
    packageDir: fixture.packageDir,
  });
  const checkpoint = await capture(workspace);
  const scope = await createPlanningScope({
    cwd: fixture.cwd,
    home: fixture.birdHome,
    create: false,
  });
  return { fixture, datePath, workspace, checkpoint, scope };
}

/**
 * Writes a private 0600 retained spill file and returns its `CheckResult` ref.
 */
export async function createRetainedSpillFile(
  options: Readonly<{
    runDirectory: string;
    name?: string;
    content: string;
  }>,
): Promise<{
  spillPath: string;
  spillsDir: string;
  spill: Extract<CheckResult["spill"], { status: "retained" }>;
}> {
  const spillsDir = join(options.runDirectory, "spills");
  await mkdir(spillsDir, { mode: 0o700, recursive: true });
  await chmod(spillsDir, 0o700);
  const filename = options.name ?? "bash-0123456789abcdef0123456789abcdef.log";
  const relativePath = `spills/${filename}`;
  const spillPath = join(options.runDirectory, relativePath);
  const rawBytes = Buffer.from(options.content, "utf8");
  await writeFile(spillPath, rawBytes, { mode: 0o600 });
  await chmod(spillPath, 0o600);
  const stats = await lstat(spillPath, { bigint: true });
  return {
    spillPath,
    spillsDir,
    spill: {
      status: "retained",
      path: relativePath,
      identity: {
        dev: stats.dev.toString(10),
        ino: stats.ino.toString(10),
      },
      byteLength: rawBytes.byteLength,
      sha256: createHash("sha256").update(rawBytes).digest("hex"),
    },
  };
}

/** Replaces `filePath` atomically with identical bytes at a fresh inode. */
export async function replaceWithSameBytesNewInode(
  filePath: string,
): Promise<void> {
  const copyPath = `${filePath}.copy`;
  await copyFile(filePath, copyPath);
  await chmod(copyPath, 0o600);
  await rename(copyPath, filePath);
}

/** Builds a safe node check command that logs hits outside the project. */
export function makeLoggedCheckCommand(
  options: Readonly<{
    hitLog: string;
    file: string;
    expectedLine: string;
    tag: string;
  }>,
): string {
  const script = [
    'const fs=require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(options.hitLog)}, ${JSON.stringify(`${options.tag}\n`)});`,
    `const text=fs.readFileSync(${JSON.stringify(options.file)}, "utf8").trim();`,
    `process.exit(text === ${JSON.stringify(options.expectedLine)} ? 0 : 1);`,
  ].join(" ");
  return `node -e '${script}'`;
}
