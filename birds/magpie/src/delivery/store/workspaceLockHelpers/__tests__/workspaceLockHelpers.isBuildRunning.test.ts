import { chmod, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { pathExists } from "../../../../planning/store/__tests__/storeFixtureHelpers.ts";
import {
  isBuildRunning,
  withWorkspaceBuildLock,
} from "../workspaceLockHelpers.ts";
import {
  DEAD_PROCESS_ID,
  OTHER_BUILD_ID,
  OWN_BUILD_ID,
  createLockFixture,
  plantLock,
} from "./workspaceLockTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("isBuildRunning", () => {
  it("creates nothing in a home without builds", async () => {
    const { scope, lockPath } = await createLockFixture();
    expect(await isBuildRunning({ scope, buildId: OWN_BUILD_ID })).toBe(false);
    expect(await pathExists(dirname(lockPath))).toBe(false);
  });

  it("reports as running only the build that holds the lock", async () => {
    const { scope } = await createLockFixture();
    await withWorkspaceBuildLock({
      scope,
      buildId: OWN_BUILD_ID,
      processId: process.pid,
      run: async () => {
        expect(await isBuildRunning({ scope, buildId: OWN_BUILD_ID })).toBe(
          true,
        );
        expect(await isBuildRunning({ scope, buildId: OTHER_BUILD_ID })).toBe(
          false,
        );
      },
    });
    expect(await isBuildRunning({ scope, buildId: OWN_BUILD_ID })).toBe(false);
  });

  it("leaves a dead process's lock in place", async () => {
    const { scope, lockPath } = await createLockFixture();
    await plantLock({
      lockPath,
      text: `${JSON.stringify({ version: 1, buildId: OWN_BUILD_ID, processId: DEAD_PROCESS_ID })}\n`,
    });
    expect(
      await isBuildRunning({
        scope,
        buildId: OWN_BUILD_ID,
        isProcessAlive: () => {
          return false;
        },
      }),
    ).toBe(false);
    expect(await readdir(dirname(lockPath))).toHaveLength(1);
  });

  it("assumes the build runs if the lock cannot be read", async () => {
    const { scope, lockPath } = await createLockFixture();
    await plantLock({ lockPath, text: "{" });
    expect(await isBuildRunning({ scope, buildId: OWN_BUILD_ID })).toBe(true);
    await chmod(lockPath, 0o600);
  });
});
