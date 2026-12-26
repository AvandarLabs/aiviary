import {
  chmod,
  link,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createObservedIo,
  createRejectedFix,
  expectUndone,
  readFolder,
  writeFiles,
  type IoStep,
  type RejectedFix,
} from "./undoTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Finds the stored file of a path in the snapshot. */
async function _findStoredFile(
  options: Readonly<{ fix: RejectedFix; path: string }>,
): Promise<string> {
  const { fix, path } = options;
  const manifest = JSON.parse(
    await readFile(join(fix.snapshotDirectory, "manifest.json"), "utf8"),
  ) as { entries: Array<{ path: string; id: string }> };
  const id = manifest.entries.find((entry) => {
    return entry.path === path;
  })?.id;
  return join(fix.snapshotDirectory, "files", id ?? "missing");
}

/** Changes the text of the snapshot's manifest. */
async function _editManifest(
  options: Readonly<{ fix: RejectedFix; edit: (text: string) => string }>,
): Promise<void> {
  const { fix, edit } = options;
  const manifestPath = join(fix.snapshotDirectory, "manifest.json");
  await writeFile(manifestPath, edit(await readFile(manifestPath, "utf8")));
}

/** Runs an undo that must stop before it changes anything in the project. */
async function _expectUntouched(
  fix: RejectedFix,
): Promise<{ reason: string; steps: string }> {
  const filesBefore = await readFolder(fix.cwd);
  const projectSteps: IoStep[] = [];
  const io = createObservedIo((step) => {
    if (step.path.startsWith(`${fix.cwd}/`)) {
      projectSteps.push(step);
    }
  });
  const result = await fix.undo(io);
  expect(projectSteps).toEqual([]);
  expect(await readFolder(fix.cwd)).toEqual(filesBefore);
  if (result.ok) {
    throw new Error("The undo did not stop.");
  }
  return { reason: result.reason, steps: result.manualSteps.join("\n") };
}

describe("undoFix refuses before it changes a file", () => {
  it.each<[string, string, (cwd: string) => Promise<void>]>([
    [
      "an edit of a file that the fix changed",
      "src/date.ts",
      (cwd) => {
        return writeFile(join(cwd, "src/date.ts"), "by hand\n");
      },
    ],
    [
      "an edit of a file that the fix added",
      "src/new.ts",
      (cwd) => {
        return writeFile(join(cwd, "src/new.ts"), "by hand\n");
      },
    ],
    [
      "a file that came back after the fix deleted it",
      "src/old.ts",
      (cwd) => {
        return writeFile(join(cwd, "src/old.ts"), "by hand\n");
      },
    ],
    [
      "an edit of another file",
      "src/keep.ts",
      (cwd) => {
        return writeFile(join(cwd, "src/keep.ts"), "by hand\n");
      },
    ],
    [
      "a changed mode",
      "src/keep.ts",
      (cwd) => {
        return chmod(join(cwd, "src/keep.ts"), 0o755);
      },
    ],
    [
      "a new file",
      "mine.ts",
      (cwd) => {
        return writeFile(join(cwd, "mine.ts"), "by hand\n");
      },
    ],
  ])("for %s", async (_name, path, edit) => {
    const fix = await createRejectedFix();
    await edit(fix.cwd);
    const { reason, steps } = await _expectUntouched(fix);

    expect(reason).toContain(path);
    expect(steps).toContain(path);
    expect(steps).toMatch(/not copied/);
    expect(steps).toMatch(/Put back src\/old\.ts|Put back src\/date\.ts/);
    expect(steps).toContain(
      "Move lib/deep/added.ts out of the project, because it was not there before the fix.",
    );
  });

  it.each<[string, (fix: RejectedFix) => Promise<void>]>([
    [
      "a damaged file",
      async (fix) => {
        await writeFile(
          await _findStoredFile({ fix, path: "src/date.ts" }),
          "RETURN\n",
        );
      },
    ],
    [
      "a changed file of the same size",
      async (fix) => {
        const storedPath = await _findStoredFile({ fix, path: "src/date.ts" });
        await writeFile(storedPath, "return NULL\n");
      },
    ],
    [
      "a missing file",
      async (fix) => {
        await rm(await _findStoredFile({ fix, path: "src/date.ts" }));
      },
    ],
    [
      "a link to an equal file",
      async (fix) => {
        const storedPath = await _findStoredFile({ fix, path: "src/date.ts" });
        await rename(storedPath, join(fix.root, "moved"));
        await symlink(join(fix.root, "moved"), storedPath);
      },
    ],
    [
      "a second name for a file",
      async (fix) => {
        const storedPath = await _findStoredFile({ fix, path: "src/date.ts" });
        await link(storedPath, join(fix.root, "second"));
      },
    ],
    [
      "a manifest that lost an entry",
      async (fix) => {
        await _editManifest({
          fix,
          edit: (text) => {
            return text.replace('"src/date.ts"', '"src/other.ts"');
          },
        });
      },
    ],
    [
      "a manifest with another mode",
      async (fix) => {
        await _editManifest({
          fix,
          edit: (text) => {
            return text.replaceAll('"0644"', '"0755"');
          },
        });
      },
    ],
    [
      "a manifest that knows an added file",
      async (fix) => {
        await _editManifest({
          fix,
          edit: (text) => {
            return text.replace('"src/keep.ts"', '"src/new.ts"');
          },
        });
      },
    ],
    [
      "a manifest of another folder",
      async (fix) => {
        await _editManifest({
          fix,
          edit: (text) => {
            return text.replace(`"cwd": "${fix.cwd}"`, '"cwd": "/elsewhere"');
          },
        });
      },
    ],
    [
      "a manifest that is no JSON",
      async (fix) => {
        await _editManifest({
          fix,
          edit: () => {
            return "{";
          },
        });
      },
    ],
  ])("for a snapshot with %s", async (_name, damage) => {
    const fix = await createRejectedFix();
    await damage(fix);
    const { reason, steps } = await _expectUntouched(fix);

    expect(reason).toMatch(/snapshot|manifest|JSON/i);
    expect(steps).toContain(fix.snapshotDirectory);
    expect(steps).toContain("src/date.ts");
  });

  it("does not offer a damaged file for the manual restore", async () => {
    const fix = await createRejectedFix();
    const storedPath = await _findStoredFile({ fix, path: "src/date.ts" });
    await writeFile(storedPath, "damaged\n");
    const { steps } = await _expectUntouched(fix);

    expect(steps).not.toContain(storedPath);
    expect(steps).toMatch(/Put back src\/date\.ts.*no intact copy/);
  });

  it("reports a damaged stored file although an edit already stopped it", async () => {
    const fix = await createRejectedFix();
    await writeFile(
      await _findStoredFile({ fix, path: "src/keep.ts" }),
      "damaged\n",
    );
    await writeFiles({ cwd: fix.cwd, files: { "src/keep.ts": "by hand\n" } });
    const { reason, steps } = await _expectUntouched(fix);

    expect(reason).toMatch(/changed after the fix ended.*src\/keep\.ts/);
    expect(steps).toMatch(/Put back src\/keep\.ts.*no intact copy/);
    expect(steps).toMatch(/Put back src\/date\.ts with mode 0644 from /);
  });

  it("does not call a file new that an ignore rule may have hidden", async () => {
    const fix = await createRejectedFix({
      git: true,
      files: { ".gitignore": "*.log\n", "run.log": "mine\n" },
      applyFix: (cwd) => {
        return writeFiles({ cwd, files: { ".gitignore": "\n" } });
      },
    });
    await writeFiles({ cwd: fix.cwd, files: { "src/date.ts": "by hand\n" } });
    const { steps } = await _expectUntouched(fix);

    expect(steps).toMatch(/Move run\.log .* if the fix added it\./);
    expect(steps).not.toContain("not there before the fix");
  });

  it("goes on once a person has put the files back", async () => {
    const fix = await createRejectedFix();
    await writeFile(
      await _findStoredFile({ fix, path: "src/date.ts" }),
      "damaged\n",
    );
    await _expectUntouched(fix);
    await writeFiles({
      cwd: fix.cwd,
      files: {
        "src/date.ts": "return null\n",
        "src/old.ts": "old\n",
      },
    });
    await chmod(join(fix.cwd, "src/run.sh"), 0o644);
    await rm(join(fix.cwd, "src/new.ts"));
    await rm(join(fix.cwd, "lib"), { recursive: true });

    expect((await fix.undo()).ok).toBe(true);
  });

  it("refuses a folder that a link replaced", async () => {
    const fix = await createRejectedFix();
    const outside = join(fix.root, "outside");
    await rename(join(fix.cwd, "src"), outside);
    await symlink(outside, join(fix.cwd, "src"));
    const filesBefore = await readFolder(outside);

    expect((await fix.undo()).ok).toBe(false);
    expect(await readFolder(outside)).toEqual(filesBefore);
  });

  it("refuses a private copy with other content", async () => {
    const fix = await createRejectedFix();
    const io = createObservedIo(({ kind, path }) => {
      if (kind === "open" && path.startsWith(`${fix.cwd}/`)) {
        throw new Error("Simulated crash");
      }
    });
    await fix.undo(io);
    await writeFile(join(fix.copiesDirectory, "files/src/date.ts"), "other\n");
    const result = await fix.undo();
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("src/date.ts"),
    });
  });
});

describe("undoFix and files that snapshots leave out", () => {
  /** Turns a link into a file with the same content, as `cp` does. */
  const _replaceLink = async (cwd: string): Promise<void> => {
    await rm(join(cwd, "AGENTS.md"));
    await writeFiles({
      cwd,
      files: { "AGENTS.md": "rules\n", "src/new.ts": "new\n" },
    });
  };

  /** Creates a project with a link that the fix turns into a file. */
  const _createLinkFix = async (git: boolean): Promise<RejectedFix> => {
    return createRejectedFix({
      git,
      files: { "CLAUDE.md": "rules\n" },
      prepare: (cwd) => {
        return symlink("CLAUDE.md", join(cwd, "AGENTS.md"));
      },
      applyFix: _replaceLink,
    });
  };

  it.each([
    ["a plain folder", false],
    ["a Git repository", true],
  ])("keeps a file that was a link before, in %s", async (_name, git) => {
    const fix = await _createLinkFix(git);
    const { reason, steps } = await _expectUntouched(fix);

    expect(reason).toMatch(/symlink: 1 before the fix, 0 now/);
    expect(steps).toMatch(/AGENTS\.md out of the project if the fix added it/);

    // The person follows the steps, and the same undo then succeeds.
    await rm(join(fix.cwd, "AGENTS.md"));
    await symlink("CLAUDE.md", join(fix.cwd, "AGENTS.md"));
    await expectUndone({ fix, result: await fix.undo() });
    expect(await readlink(join(fix.cwd, "AGENTS.md"))).toBe("CLAUDE.md");
  });

  it("keeps files that shared their content before", async () => {
    const fix = await createRejectedFix({
      files: { "a.txt": "shared\n" },
      prepare: (cwd) => {
        return link(join(cwd, "a.txt"), join(cwd, "b.txt"));
      },
      applyFix: async (cwd) => {
        await writeFiles({ cwd, files: { "a.tmp": "rewritten\n" } });
        await rename(join(cwd, "a.tmp"), join(cwd, "a.txt"));
      },
    });
    const { reason } = await _expectUntouched(fix);
    expect(reason).toMatch(/hardlink: 2 before the fix, 0 now/);
  });

  it("does not succeed if a tracked link is missing in the end", async () => {
    const fix = await createRejectedFix({
      git: true,
      files: { "CLAUDE.md": "rules\n" },
      prepare: (cwd) => {
        return symlink("CLAUDE.md", join(cwd, "AGENTS.md"));
      },
      applyFix: async (cwd) => {
        // Another link hides from a count that this one is gone.
        await _replaceLink(cwd);
        await symlink("CLAUDE.md", join(cwd, "OTHER.md"));
      },
    });
    const result = await fix.undo();
    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("AGENTS.md"),
    });
    expect(
      await readFile(join(fix.copiesDirectory, "files/AGENTS.md"), "utf8"),
    ).toBe("rules\n");
  });
});
