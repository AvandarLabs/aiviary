import {
  chmod,
  link,
  lstat,
  mkdir,
  rename,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_FILES,
} from "../../../guards/checkpoint/checkpoint.types.ts";
import {
  MAX_PLAN_PATH_LISTING_BYTES,
  createEligibleListingFromPaths,
  createPlanningScope,
  scanPlanTree,
} from "../workspaceHelpers.ts";
import {
  DATES_DIGEST,
  EMPTY_DIGEST,
  PLAN_RUN_ID,
  writeDatesFixtureFile,
} from "./workspaceTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("planning tree drift, retention, scope checks, bounds, and 16 KiB listing", () => {
  it("detects same-size edit, chmod, deletion, and ignored-after-pin drift across retained paths", async () => {
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    const datePath = await writeDatesFixtureFile(fixture.cwd);
    const notesPath = join(fixture.cwd, "notes.txt");
    await writeFile(notesPath, "visible-1\n", "utf8");
    await chmod(datePath, 0o644);
    await chmod(notesPath, 0o644);

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "drift-home"),
      create: true,
    });
    const pinned = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
    });

    // Same-size edit preserving mtime/atime must still change the digest.
    const originalDateStats = await lstat(datePath);
    await writeFile(datePath, "return zero\n", "utf8");
    await utimes(datePath, originalDateStats.atime, originalDateStats.mtime);
    const afterSameSize = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterSameSize.digest).not.toBe(pinned.digest);

    await writeFile(datePath, "return null\n", "utf8");
    const restored = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(restored.digest).toBe(pinned.digest);

    // Mode-only chmod drift.
    await chmod(datePath, 0o755);
    const afterChmod = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterChmod.digest).not.toBe(pinned.digest);
    await chmod(datePath, 0o644);

    // Ignored-after-pin drift via .git/info/exclude.
    await writeFile(
      join(fixture.cwd, ".git", "info", "exclude"),
      "notes.txt\n",
      "utf8",
    );
    const afterExcludeUnchanged = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterExcludeUnchanged.digest).toBe(pinned.digest);

    await writeFile(notesPath, "visible-2\n", "utf8");
    const afterIgnoredEdit = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterIgnoredEdit.digest).not.toBe(pinned.digest);

    await unlink(notesPath);
    const afterIgnoredDelete = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: DATES_DIGEST,
      retainedPaths: pinned.initialPaths,
    });
    expect(afterIgnoredDelete.digest).not.toBe(afterIgnoredEdit.digest);
    expect(afterIgnoredDelete.digest).not.toBe(pinned.digest);
  });

  it("rejects scope swaps, incomparable retained paths, and byte/file limit overflows", async () => {
    const swapFixture = await createCheckpointTempFixture();
    await writeDatesFixtureFile(swapFixture.cwd);
    const plainScope = await createPlanningScope({
      cwd: swapFixture.cwd,
      home: join(swapFixture.root, "swap-home"),
      create: true,
    });
    await initCheckpointGitRepo(swapFixture.cwd);
    await expect(
      scanPlanTree({
        scope: plainScope,
        runId: PLAN_RUN_ID,
        declarationDigest: EMPTY_DIGEST,
      }),
    ).rejects.toThrow(/scope|git/i);

    const cwdSwapFixture = await createCheckpointTempFixture();
    await writeDatesFixtureFile(cwdSwapFixture.cwd);
    const cwdScope = await createPlanningScope({
      cwd: cwdSwapFixture.cwd,
      home: join(cwdSwapFixture.root, "cwd-swap-home"),
      create: true,
    });
    await rename(cwdSwapFixture.cwd, `${cwdSwapFixture.cwd}-old`);
    await mkdir(cwdSwapFixture.cwd, { recursive: true });
    await writeDatesFixtureFile(cwdSwapFixture.cwd);
    await expect(
      scanPlanTree({
        scope: cwdScope,
        runId: PLAN_RUN_ID,
        declarationDigest: EMPTY_DIGEST,
      }),
    ).rejects.toThrow();

    const hardlinkFixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(hardlinkFixture.cwd);
    const datePath = await writeDatesFixtureFile(hardlinkFixture.cwd);
    const hardlinkScope = await createPlanningScope({
      cwd: hardlinkFixture.cwd,
      home: join(hardlinkFixture.root, "hardlink-home"),
      create: true,
    });
    const pinned = await scanPlanTree({
      scope: hardlinkScope,
      runId: PLAN_RUN_ID,
      declarationDigest: EMPTY_DIGEST,
    });
    await link(datePath, join(hardlinkFixture.root, "external-alias.ts"));
    await expect(
      scanPlanTree({
        scope: hardlinkScope,
        runId: PLAN_RUN_ID,
        declarationDigest: EMPTY_DIGEST,
        retainedPaths: pinned.initialPaths,
      }),
    ).rejects.toThrow(/incomparable|excluded/i);

    const overflowBytesFixture = await createCheckpointTempFixture();
    const bigFile = join(overflowBytesFixture.cwd, "big.bin");
    await writeFile(bigFile, "");
    await truncate(bigFile, MAX_CHECKPOINT_BYTES + 1);
    const overflowScope = await createPlanningScope({
      cwd: overflowBytesFixture.cwd,
      home: join(overflowBytesFixture.root, "bytes-home"),
      create: true,
    });
    await expect(
      scanPlanTree({
        scope: overflowScope,
        runId: PLAN_RUN_ID,
        declarationDigest: EMPTY_DIGEST,
      }),
    ).rejects.toThrow(/byte|limit/i);

    const tooManyRetained = Array.from(
      { length: MAX_CHECKPOINT_FILES + 1 },
      (_unused, index) => {
        return `file-${index}.txt`;
      },
    );
    const countFixture = await createCheckpointTempFixture();
    const countScope = await createPlanningScope({
      cwd: countFixture.cwd,
      home: join(countFixture.root, "count-home"),
      create: true,
    });
    await expect(
      scanPlanTree({
        scope: countScope,
        runId: PLAN_RUN_ID,
        declarationDigest: EMPTY_DIGEST,
        retainedPaths: tooManyRetained,
      }),
    ).rejects.toThrow(/limit|retained|overflow/i);
  });

  it("lists sorted whole eligible names within 16 KiB UTF-8 with an exact omission count", () => {
    expect(MAX_PLAN_PATH_LISTING_BYTES).toBe(16_384);

    const small = createEligibleListingFromPaths({
      paths: ["a.ts", "B.ts", "_a.ts"],
    });
    expect(small).toEqual({
      paths: ["B.ts", "_a.ts", "a.ts"],
      omittedCount: 0,
      excludedCount: 0,
      totalCount: 3,
      byteLength: Buffer.byteLength("B.ts\n_a.ts\na.ts", "utf8"),
    });

    // Multibyte names stay whole and strictly <= 16,384 UTF-8 bytes.
    const multibyteNames = Array.from({ length: 450 }, (_unused, index) => {
      const padded = String(index).padStart(3, "0");
      return `src/日付-モジュール-${padded}/検証ファイル-${padded}.ts`;
    });
    const bounded = createEligibleListingFromPaths({ paths: multibyteNames });
    expect(bounded.totalCount).toBe(multibyteNames.length);
    expect(bounded.omittedCount).toBe(
      multibyteNames.length - bounded.paths.length,
    );
    expect(bounded.omittedCount).toBeGreaterThan(0);
    expect(bounded.paths.length).toBeGreaterThan(0);
    expect(bounded.byteLength).toBe(
      Buffer.byteLength(bounded.paths.join("\n"), "utf8"),
    );
    expect(bounded.byteLength).toBeLessThanOrEqual(MAX_PLAN_PATH_LISTING_BYTES);

    // Exact prefix of sorted names; adding next name exceeds 16 KiB.
    const sortedAll = [...multibyteNames].sort();
    expect(bounded.paths).toEqual(sortedAll.slice(0, bounded.paths.length));
    const withNext = sortedAll.slice(0, bounded.paths.length + 1).join("\n");
    expect(Buffer.byteLength(withNext, "utf8")).toBeGreaterThan(
      MAX_PLAN_PATH_LISTING_BYTES,
    );

    // Exact 16,384-byte boundary: adding 1 more path omits it.
    const exactParts = [
      ...Array.from({ length: 8 }, (_unused, index) => {
        return `a${index}/${"x".repeat(1997)}`;
      }),
      `a8/${"x".repeat(373)}`,
    ];
    expect(Buffer.byteLength(exactParts.join("\n"), "utf8")).toBe(
      MAX_PLAN_PATH_LISTING_BYTES,
    );
    const exactResult = createEligibleListingFromPaths({
      paths: [...exactParts, "z.ts"],
    });
    expect(exactResult).toEqual({
      paths: exactParts,
      omittedCount: 1,
      excludedCount: 0,
      totalCount: 10,
      byteLength: MAX_PLAN_PATH_LISTING_BYTES,
    });
  });

  it("filters out lexically unreadable planning paths before budgeting 16 KiB while retaining them in scanPlanTree", async () => {
    // Unreadable names are excluded before budgeting byte allowance.
    const hugeAtName = `@${"x".repeat(100)}.ts`;
    const filtered = createEligibleListingFromPaths({
      paths: [
        "@types.ts",
        hugeAtName,
        "~/home.ts",
        "file:doc.ts",
        "bad\u00A0space.ts",
        "sub\\back.ts",
        ".env",
        "node_modules/pkg/index.js",
        "a".repeat(2049),
        "a.ts",
        "z.ts",
      ],
      maxBytes: 16,
    });
    expect(filtered).toEqual({
      paths: ["a.ts", "z.ts"],
      omittedCount: 0,
      excludedCount: 9,
      totalCount: 2,
      byteLength: Buffer.byteLength("a.ts\nz.ts", "utf8"),
    });

    // Real Git repo with `@types.ts`: retained for digest, excluded in list.
    const fixture = await createCheckpointTempFixture();
    await initCheckpointGitRepo(fixture.cwd);
    await writeDatesFixtureFile(fixture.cwd);
    const atTypesPath = join(fixture.cwd, "@types.ts");
    await writeFile(atTypesPath, "export type X = number;\n", "utf8");
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts", "@types.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add @types.ts"],
    });

    const scope = await createPlanningScope({
      cwd: fixture.cwd,
      home: join(fixture.root, "at-types-home"),
      create: true,
    });
    const firstScan = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: EMPTY_DIGEST,
    });
    expect(firstScan.initialPaths).toContain("@types.ts");
    expect(firstScan.presentPaths).toContain("@types.ts");
    expect(firstScan.pathListing.paths).toEqual(["README.md", "src/date.ts"]);
    expect(firstScan.pathListing.excludedCount).toBe(1);
    expect(firstScan.pathListing.totalCount).toBe(2);
    expect(firstScan.pathListing.omittedCount).toBe(0);

    // Editing `@types.ts` still changes the retained tree digest.
    await writeFile(atTypesPath, "export type X = string;\n", "utf8");
    const editedScan = await scanPlanTree({
      scope,
      runId: PLAN_RUN_ID,
      declarationDigest: EMPTY_DIGEST,
      retainedPaths: firstScan.initialPaths,
    });
    expect(editedScan.digest).not.toBe(firstScan.digest);
  });
});
