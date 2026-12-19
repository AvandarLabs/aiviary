import { spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  hashDirectoryTree,
  INNER_FIXTURE_IDS,
  loadFixture,
  stagePublicFixture,
} from "./fixtures.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const ids = [...INNER_FIXTURE_IDS];

/** Expected failure pattern in hidden/public test output for each buggy defect. */
const EXPECTED_BUGGY_FAILURES: Readonly<Record<string, RegExp>> = {
  "inclusive-date-filter": /end|endpoint|same-day|inclusive|2024-02-29/i,
  "stable-dedupe": /first|last|order|stable/i,
  "csv-quoted-fields": /quote|comma|SyntaxError|unclosed/i,
  "cli-exit-status": /stderr|status|exit|2|Invalid JSON|Usage/i,
};

/** Recursively collects relative file paths inside `dir`. */
async function _listFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory()
        ? _listFiles(join(dir, entry.name), rel)
        : Promise.resolve([rel]);
    }),
  );
  return nested.flat().sort();
}

/** Runs `node --test` on public + injected hidden tests in a staged copy. */
async function _runGraderCheck(options: {
  fixtureId: string;
  applyReference: boolean;
  repoRoot: string;
}): Promise<{ status: number | null; output: string }> {
  const fixture = await loadFixture(options.fixtureId, options.repoRoot);
  const stageRoot = await realpath(
    await mkdtemp(join(tmpdir(), `fixture-grade-${options.fixtureId}-`)),
  );
  try {
    const workDir = join(stageRoot, "app");
    await stagePublicFixture({
      fixture,
      destination: workDir,
    });
    const beforeFiles = await _listFiles(workDir);
    expect(beforeFiles).not.toContain("test/hidden.test.mjs");
    expect(
      beforeFiles.some((file) => {
        return file.includes("hidden") || file.includes("reference");
      }),
    ).toBe(false);
    const hiddenBytes = await readFile(fixture.hiddenPath);
    const publicTestBytes = await readFile(
      join(workDir, "test", "public.test.js"),
    );
    expect(publicTestBytes.equals(hiddenBytes)).toBe(false);

    if (options.applyReference) {
      const referenceBytes = await readFile(fixture.referencePath);
      await writeFile(
        join(workDir, ...fixture.allowedPath.split("/")),
        referenceBytes,
        { mode: 0o644 },
      );
    }
    const injectedHidden = join(workDir, "test", "hidden.test.mjs");
    await writeFile(injectedHidden, hiddenBytes, { mode: 0o644 });
    const result = spawnSync(
      process.execPath,
      ["--test", "test/public.test.js", "test/hidden.test.mjs"],
      { cwd: workDir, encoding: "utf8", timeout: 15_000 },
    );
    return {
      status: result.status,
      output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    };
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }
}

describe("inner repair fixtures and controls", () => {
  it.each(ids)("rejects buggy and accepts reference %s", async (id) => {
    const fixture = await loadFixture(id, REPO_ROOT);
    expect(fixture.id).toBe(id);
    expect(fixture.prompt.length).toBeGreaterThan(20);
    expect(fixture.prompt).toContain(fixture.allowedPath);
    expect(fixture.prompt).toContain("node --test");
    expect(fixture.publicTreeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(fixture.verifierHash).toMatch(/^[0-9a-f]{64}$/);
    expect(fixture.taskDigest).toMatch(/^[0-9a-f]{64}$/);

    // Verify independent public copies staged for both arms are byte-identical.
    const armStage = await realpath(
      await mkdtemp(join(tmpdir(), `fixture-arms-${id}-`)),
    );
    try {
      const armA = join(armStage, "arm-a");
      const armB = join(armStage, "arm-b");
      await stagePublicFixture({ fixture, destination: armA });
      await stagePublicFixture({ fixture, destination: armB });
      const hashA = await hashDirectoryTree(armA);
      const hashB = await hashDirectoryTree(armB);
      expect(hashA).toEqual(hashB);
      expect(hashA.treeHash).toBe(fixture.publicTreeHash);
    } finally {
      await rm(armStage, { recursive: true, force: true });
    }

    const buggy = await _runGraderCheck({
      fixtureId: id,
      applyReference: false,
      repoRoot: REPO_ROOT,
    });
    const fixed = await _runGraderCheck({
      fixtureId: id,
      applyReference: true,
      repoRoot: REPO_ROOT,
    });
    expect([buggy.status, fixed.status], fixed.output).toEqual([1, 0]);
    const expectedPattern = EXPECTED_BUGGY_FAILURES[id];
    expect(expectedPattern).toBeDefined();
    expect(buggy.output).toMatch(expectedPattern as RegExp);
  });

  it("rejects unknown IDs, prompt/digest mismatches, and tampered trees", async () => {
    await expect(loadFixture("nonexistent-task", REPO_ROOT)).rejects.toThrow();

    const loaded = await Promise.all(
      ids.map((id) => {
        return loadFixture(id, REPO_ROOT);
      }),
    );
    const digests = new Set(
      loaded.map((fixture) => {
        return fixture.taskDigest;
      }),
    );
    const prompts = new Set(
      loaded.map((fixture) => {
        return fixture.prompt;
      }),
    );
    expect(digests.size).toBe(4);
    expect(prompts.size).toBe(4);

    const copyRoot = await realpath(
      await mkdtemp(join(tmpdir(), "fixture-tamper-")),
    );
    try {
      await mkdir(join(copyRoot, "evals", "magpie"), { recursive: true });
      await cp(
        join(REPO_ROOT, "evals", "magpie", "inner"),
        join(copyRoot, "evals", "magpie", "inner"),
        { recursive: true },
      );
      await expect(
        loadFixture("inclusive-date-filter", copyRoot),
      ).resolves.toMatchObject({ id: "inclusive-date-filter" });

      // Prompt mismatch in task YAML.
      const taskPath = join(
        copyRoot,
        "evals",
        "magpie",
        "inner",
        "tasks",
        "inclusive-date-filter.yaml",
      );
      const originalTask = await readFile(taskPath, "utf8");
      await writeFile(taskPath, `${originalTask}  Extra hint.\n`, "utf8");
      await expect(
        loadFixture("inclusive-date-filter", copyRoot),
      ).rejects.toThrow();
      await writeFile(taskPath, originalTask, "utf8");

      // Public file mutation.
      const publicFile = join(
        copyRoot,
        "evals",
        "magpie",
        "inner",
        "fixtures",
        "stable-dedupe",
        "src",
        "dedupe.js",
      );
      const originalPublic = await readFile(publicFile, "utf8");
      await writeFile(publicFile, `${originalPublic}\n`, "utf8");
      await expect(loadFixture("stable-dedupe", copyRoot)).rejects.toThrow();
      await writeFile(publicFile, originalPublic, "utf8");

      // Hidden test mutation.
      const hiddenFile = join(
        copyRoot,
        "evals",
        "magpie",
        "inner",
        "hidden",
        "csv-quoted-fields.test.mjs",
      );
      const originalHidden = await readFile(hiddenFile, "utf8");
      await writeFile(hiddenFile, `${originalHidden}\n`, "utf8");
      await expect(
        loadFixture("csv-quoted-fields", copyRoot),
      ).rejects.toThrow();
      await writeFile(hiddenFile, originalHidden, "utf8");

      // Digest mismatch in fixtures.v1.json.
      const manifestPath = join(
        copyRoot,
        "evals",
        "magpie",
        "inner",
        "fixtures.v1.json",
      );
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        fixtures: Record<string, { taskDigest: string }>;
      };
      const entry = manifest.fixtures["cli-exit-status"];
      if (entry !== undefined) {
        entry.taskDigest = "0".repeat(64);
      }
      await writeFile(
        manifestPath,
        `${JSON.stringify(manifest, undefined, 2)}\n`,
      );
      await expect(loadFixture("cli-exit-status", copyRoot)).rejects.toThrow();
    } finally {
      await rm(copyRoot, { recursive: true, force: true });
    }
  });

  it("stages exact public file and directory modes under a restrictive non-0022 umask", async () => {
    const stageRoot = await realpath(
      await mkdtemp(join(tmpdir(), "fixture-umask-")),
    );
    const dest = join(stageRoot, "staged");
    const modulePath = join(
      REPO_ROOT,
      "scripts",
      "magpie-eval",
      "fixtures",
      "fixtures.ts",
    );
    try {
      const script = [
        `import { loadFixture, stagePublicFixture } from ${JSON.stringify(modulePath)};`,
        "process.umask(0o077);",
        `const fixture = await loadFixture("inclusive-date-filter", ${JSON.stringify(REPO_ROOT)});`,
        `await stagePublicFixture({ fixture, destination: ${JSON.stringify(dest)} });`,
      ].join("\n");
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const fixture = await loadFixture("inclusive-date-filter", REPO_ROOT);
      const staged = await hashDirectoryTree(dest);
      expect(staged.treeHash).toBe(fixture.publicTreeHash);
    } finally {
      await rm(stageRoot, { recursive: true, force: true });
    }
  });

  it("rejects symlinked fixture root and symlinked ancestor directories", async () => {
    const copyRoot = await realpath(
      await mkdtemp(join(tmpdir(), "fixture-symlink-")),
    );
    try {
      await mkdir(join(copyRoot, "evals", "magpie"), { recursive: true });
      await cp(
        join(REPO_ROOT, "evals", "magpie", "inner"),
        join(copyRoot, "evals", "magpie", "inner"),
        { recursive: true },
      );
      const innerDir = join(copyRoot, "evals", "magpie", "inner");

      // 1. Direct symlinked fixture root passed to hashDirectoryTree.
      const realFixture = join(innerDir, "fixtures", "inclusive-date-filter");
      const linkedFixture = join(copyRoot, "linked-fixture-root");
      await symlink(realFixture, linkedFixture);
      await expect(hashDirectoryTree(linkedFixture)).rejects.toThrow();

      // 2. Symlinked `hidden` ancestor directory under evals/magpie/inner.
      const hiddenDir = join(innerDir, "hidden");
      const movedHidden = join(copyRoot, "moved-hidden");
      await rename(hiddenDir, movedHidden);
      await symlink(movedHidden, hiddenDir);
      await expect(
        loadFixture("inclusive-date-filter", copyRoot),
      ).rejects.toThrow();
      await rm(hiddenDir);
      await rename(movedHidden, hiddenDir);

      // 3. Symlinked `fixtures` ancestor directory under evals/magpie/inner.
      const fixturesDir = join(innerDir, "fixtures");
      const movedFixtures = join(copyRoot, "moved-fixtures");
      await rename(fixturesDir, movedFixtures);
      await symlink(movedFixtures, fixturesDir);
      await expect(
        loadFixture("inclusive-date-filter", copyRoot),
      ).rejects.toThrow();
    } finally {
      await rm(copyRoot, { recursive: true, force: true });
    }
  });
});
