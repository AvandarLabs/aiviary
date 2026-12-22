import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateRunStorage } from "../../../checkpoint/storageHelpers/storageHelpers.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { Workspace } from "../../../safety/safety.types.ts";

/** Temporary workspace and private run directory for spill retention tests. */
export type ShellTempFixture = {
  root: string;
  cwd: string;
  birdHome: string;
  launchRoot: string;
  packageDir: string;
  tempDirectory: string;
  workspace: Workspace;
  runDirectory: string;
  cleanup: () => Promise<void>;
};

const _fixtures: ShellTempFixture[] = [];

/**
 * Creates a temporary workspace and private run directory for spill tests.
 *
 * Called by `retainSpill` and `createShell` unit tests.
 */
export async function createShellTempFixture(): Promise<ShellTempFixture> {
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-shell-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, "workspace");
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, "launch-0123456789abcdef");
  const packageDir = join(launchRoot, "package");
  const childHome = join(launchRoot, "home");
  const tempDirectory = join(launchRoot, "tmp");

  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
    mkdir(childHome, { recursive: true }),
    mkdir(tempDirectory, { recursive: true }),
  ]);

  const workspace = await createWorkspace({ cwd, packageDir });
  const storage = await createPrivateRunStorage({ workspace });
  const fixture: ShellTempFixture = {
    root,
    cwd,
    birdHome,
    launchRoot,
    packageDir,
    tempDirectory,
    workspace,
    runDirectory: storage.runDirectory,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
  _fixtures.push(fixture);
  return fixture;
}

/**
 * Removes all temporary shell fixtures created during the current test.
 *
 * Called from `afterEach` hooks in `retainSpill` and `createShell` tests.
 */
export async function cleanupShellTempFixtures(): Promise<void> {
  await Promise.all(
    _fixtures.splice(0).map((fixture) => {
      return fixture.cleanup();
    }),
  );
}
