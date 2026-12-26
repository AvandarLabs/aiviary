import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { WorkspaceScope } from "../../../../guards/safety/safety.types.ts";
import { createPlanHarness } from "../../../../planning/store/__tests__/storeTestHelpers.ts";

/** Build ID that the tests ask a lock for. */
export const OWN_BUILD_ID = "a".repeat(32);

/** Build ID of the other holder. */
export const OTHER_BUILD_ID = "b".repeat(32);

/** Process ID that the injected probes report as dead. */
export const DEAD_PROCESS_ID = 4242;

/** Process ID that the injected probes report as alive. */
export const LIVE_PROCESS_ID = 4343;

/** Builds the content of a lock file. */
export function buildLockText(
  owner: Readonly<{ buildId: string; processId: number }>,
): string {
  return `${JSON.stringify({ version: 1, ...owner })}\n`;
}

/** Creates a disposable project and the path that its lock must have. */
export async function createLockFixture(): Promise<{
  root: string;
  cwd: string;
  home: string;
  scope: WorkspaceScope;
  lockPath: string;
}> {
  const { root, cwd, home, scope } = await createPlanHarness();
  const { dev, ino } = await lstat(cwd, { bigint: true });
  const hash = createHash("sha256").update(`${dev}:${ino}`).digest("hex");
  const lockPath = join(home, "builds", `.workspace-${hash}.lock`);
  return { root, cwd, home, scope, lockPath };
}

/** Writes a private lock file as another process would leave it. */
export async function plantLock(
  options: Readonly<{ lockPath: string; text: string }>,
): Promise<void> {
  await mkdir(dirname(options.lockPath), { recursive: true, mode: 0o700 });
  await writeFile(options.lockPath, options.text, { mode: 0o600, flag: "wx" });
}

/** Reads what identifies one lock file, to prove that it was left alone. */
export async function readLockState(
  lockPath: string,
): Promise<{ ino: bigint; links: bigint; text: string }> {
  const stats = await lstat(lockPath, { bigint: true });
  return {
    ino: stats.ino,
    links: stats.nlink,
    text: await readFile(lockPath, "utf8"),
  };
}

/** Returns the ID of a real process that has already ended. */
export function getEndedProcessId(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

const _CONTENDER_SCRIPT = `
import { once } from "node:events";
const [lockUrl, scopeUrl, cwd, home, buildId] = process.argv.slice(1);
const { withWorkspaceBuildLock } = await import(lockUrl);
const { createPlanningScope } = await import(scopeUrl);
const scope = await createPlanningScope({ cwd, home, create: false });
console.log("ready");
await once(process.stdin, "data");
try {
  await withWorkspaceBuildLock({
    scope,
    buildId,
    processId: process.pid,
    run: async () => {
      console.log("won");
      await once(process.stdin, "end");
    },
  });
} catch (error) {
  console.log("refused " + error.message);
}
`;

/** A real process that competes for the lock once it is told to start. */
export type LockContender = {
  buildId: string;
  processId: number;
  start: () => void;
  readLine: () => Promise<string>;
  finish: () => Promise<void>;
};

/** Ends a contender's input and waits until it has exited. */
async function _finishContender(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.stdin?.end();
  await exited;
}

/** Starts a process that waits for `start()` before it takes the lock. */
export async function startLockContender(
  options: Readonly<{ cwd: string; home: string; buildId: string }>,
): Promise<LockContender> {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      _CONTENDER_SCRIPT,
      new URL("../workspaceLockHelpers.ts", import.meta.url).href,
      new URL(
        "../../../../planning/workspace/workspaceHelpers.ts",
        import.meta.url,
      ).href,
      options.cwd,
      options.home,
      options.buildId,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const readLine = async (): Promise<string> => {
    const line = await lines.next();
    return line.done === true ? "" : line.value;
  };
  if ((await readLine()) !== "ready" || child.pid === undefined) {
    throw new Error("The lock contender did not start.");
  }
  return {
    buildId: options.buildId,
    processId: child.pid,
    start: () => {
      child.stdin.write("start\n");
    },
    readLine,
    finish: () => {
      return _finishContender(child);
    },
  };
}
