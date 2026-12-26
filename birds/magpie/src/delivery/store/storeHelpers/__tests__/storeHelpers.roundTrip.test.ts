import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  hashFileBytes,
  pathExists,
} from "../../../../planning/store/__tests__/storeFixtureHelpers.ts";
import { createPlanHarness } from "../../../../planning/store/__tests__/storeTestHelpers.ts";
import { createWorkspaceBuild } from "../../../__tests__/deliveryTestHelpers.ts";
import {
  MAX_BUILD_BYTES,
  allocateBuildId,
  createBuild,
  readBuild,
  updateBuild,
} from "../storeHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("saved builds", () => {
  it("saves, rereads and updates one private build record", async () => {
    const { scope, home } = await createPlanHarness();
    const buildId = allocateBuildId();
    const build = createWorkspaceBuild({
      scope,
      overrides: {
        buildId,
        savedTree: {
          files: [
            {
              path: "__proto__",
              mode: "0644",
              size: 3,
              sha256: "b".repeat(64),
            },
          ],
          absent: ["src/old.ts"],
        },
      },
    });

    const saved = await createBuild({ scope, build });

    const buildPath = join(home, "builds", buildId, "build.json");
    const stats = await lstat(buildPath, { bigint: true });
    expect(saved).toStrictEqual({
      record: build,
      pin: {
        identity: { dev: String(stats.dev), ino: String(stats.ino) },
        sha256: await hashFileBytes(buildPath),
      },
    });
    expect(Number(stats.mode & 0o7777n)).toBe(0o600);
    expect(await readdir(join(home, "builds", buildId))).toEqual([
      "build.json",
    ]);
    expect(await readBuild({ scope, buildId })).toStrictEqual(saved);

    const updated = await updateBuild({
      scope,
      expectedBuild: saved,
      nextRecord: { ...saved.record, state: "closed", isTreeSaved: true },
    });

    expect(updated.record).toStrictEqual({
      ...build,
      state: "closed",
      isTreeSaved: true,
    });
    expect(updated.pin).not.toEqual(saved.pin);
    expect(await readBuild({ scope, buildId })).toStrictEqual(updated);
  });

  it("returns what a later read returns when an optional field is undefined", async () => {
    const { scope } = await createPlanHarness();
    const build = createWorkspaceBuild({
      scope,
      overrides: { stop: undefined },
    });

    const saved = await createBuild({ scope, build });

    expect(saved).toStrictEqual(
      await readBuild({ scope, buildId: build.buildId }),
    );
  });

  it("lets one of two racing updates from the same pin win", async () => {
    const { scope } = await createPlanHarness();
    const saved = await createBuild({
      scope,
      build: createWorkspaceBuild({ scope }),
    });

    const results = await Promise.allSettled(
      (["stopped", "closed"] as const).map((state) => {
        return updateBuild({
          scope,
          expectedBuild: saved,
          nextRecord: { ...saved.record, state },
        });
      }),
    );

    const winners = results.filter((result) => {
      return result.status === "fulfilled";
    });
    expect(winners).toHaveLength(1);
    expect(
      await readBuild({ scope, buildId: saved.record.buildId }),
    ).toStrictEqual(winners[0]?.value);
  });

  it("refuses an update from an older version of the record", async () => {
    const { scope } = await createPlanHarness();
    const first = await createBuild({
      scope,
      build: createWorkspaceBuild({ scope }),
    });
    const second = await updateBuild({
      scope,
      expectedBuild: first,
      nextRecord: { ...first.record, state: "stopped" },
    });

    await expect(
      updateBuild({
        scope,
        expectedBuild: first,
        nextRecord: { ...first.record, state: "closed" },
      }),
    ).rejects.toThrow(
      `Build ${first.record.buildId} was changed by another command since it was read.`,
    );
    expect(
      await readBuild({ scope, buildId: first.record.buildId }),
    ).toStrictEqual(second);
  });

  it("never replaces an existing build when creating one", async () => {
    const { scope } = await createPlanHarness();
    const build = createWorkspaceBuild({ scope });
    const saved = await createBuild({ scope, build });

    await expect(
      createBuild({ scope, build: { ...build, state: "closed" } }),
    ).rejects.toThrow(
      `Delivery record directory already exists for ${build.buildId}.`,
    );
    expect(await readBuild({ scope, buildId: build.buildId })).toStrictEqual(
      saved,
    );
  });

  it("allocates a new valid ID each time", () => {
    const buildIds = [allocateBuildId(), allocateBuildId()];
    expect(new Set(buildIds).size).toBe(2);
    buildIds.forEach((buildId) => {
      expect(buildId).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  it("refuses a record over 16 MiB and keeps what was saved before", async () => {
    const { scope, home } = await createPlanHarness();
    const build = createWorkspaceBuild({ scope });
    const longText = "x".repeat(5 * 1024 * 1024);
    const createStoppedBuild = (reason: string): typeof build => {
      const stop = { stage: longText, reason, fix: longText, failingIds: [] };
      return { ...build, stop };
    };
    const reasonLength =
      MAX_BUILD_BYTES -
      Buffer.byteLength(`${JSON.stringify(createStoppedBuild(""))}\n`);
    const tooLarge = createStoppedBuild("x".repeat(reasonLength + 1));
    const capError = "exceeds 16777216 byte JSON size limit.";
    const buildDirectory = join(home, "builds", build.buildId);

    await expect(createBuild({ scope, build: tooLarge })).rejects.toThrow(
      capError,
    );
    expect(await pathExists(join(home, "builds"))).toBe(false);

    const largest = await createBuild({
      scope,
      build: createStoppedBuild("x".repeat(reasonLength)),
    });
    expect(await readFile(join(buildDirectory, "build.json"))).toHaveLength(
      MAX_BUILD_BYTES,
    );
    await expect(
      updateBuild({ scope, expectedBuild: largest, nextRecord: tooLarge }),
    ).rejects.toThrow(capError);
    expect(
      (await readBuild({ scope, buildId: build.buildId })).pin,
    ).toStrictEqual(largest.pin);
  });
});
