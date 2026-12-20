import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as l1ControlsModule from "../l1Controls.ts";
import { assertMinimalRuntimeWorkspaceInventory } from "../l1Controls.ts";
import { PREPARE_SH, REPO_ROOT } from "./stageTestHelpers.ts";

/** Recursively collects sorted relative paths under `dir`. */
async function _collectRelativeFiles(
  dir: string,
  prefix = "",
): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const relativePath =
        prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        return _collectRelativeFiles(join(dir, entry.name), relativePath);
      }
      return Promise.resolve([relativePath]);
    }),
  );
  return nested.flat().sort();
}

/** Runs `prepare.sh --stage-workspace-src <dest>` and returns status+stderr. */
function _execStageWorkspaceSrc(dest: string): {
  status: number;
  stderr: string;
} {
  try {
    execFileSync("bash", [PREPARE_SH, "--stage-workspace-src", dest], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stderr: "" };
  } catch (error: unknown) {
    const failed = error as { status?: number; stderr?: Buffer | string };
    return {
      status: failed.status ?? -1,
      stderr: String(failed.stderr ?? ""),
    };
  }
}

describe("stage minimal runtime workspace inventory", () => {
  it("prepare.sh packages ONLY minimal runtime files and executes both arms and forwarder", async () => {
    const prepText = await readFile(PREPARE_SH, "utf8");
    expect(prepText).not.toContain('"$REPO_ROOT/scripts"');
    expect(prepText).not.toContain('"$REPO_ROOT/birds"');
    [
      "scripts/magpie-eval/barePi/main.ts",
      "scripts/magpie-eval/barePi/barePi.ts",
      "scripts/magpie-eval/relay/forwarder.ts",
      "scripts/magpie-eval/relay/headers.ts",
      "birds/magpie-legacy",
      "packages/core",
      "--ignore-scripts",
    ].forEach((token) => {
      expect(prepText).toContain(token);
    });
    expect("stageMinimalRuntimeWorkspaceTree" in l1ControlsModule).toBe(false);

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-minimal-runtime-")),
    );
    try {
      const workspaceDir = join(tempRoot, "workspace");
      execFileSync(
        "bash",
        [PREPARE_SH, "--stage-workspace-src", workspaceDir],
        {
          encoding: "utf8",
        },
      );
      const files = await _collectRelativeFiles(workspaceDir);
      expect(() => {
        return assertMinimalRuntimeWorkspaceInventory(files);
      }).not.toThrow();

      const forbiddenCheck = files.filter((relativePath) => {
        return (
          relativePath.startsWith("evals/") ||
          relativePath.startsWith("scripts/magpie-eval/innerGrade/") ||
          relativePath.startsWith("scripts/magpie-eval/fixtures/") ||
          relativePath.startsWith("scripts/magpie-eval/stage/") ||
          relativePath.startsWith("scripts/magpie-eval/campaign/") ||
          relativePath.startsWith("scripts/magpie-eval/cli/") ||
          relativePath.startsWith("scripts/magpie-eval/report/") ||
          relativePath === "scripts/magpie-eval/relay/relay.ts" ||
          relativePath.startsWith("birds/crow/") ||
          relativePath.startsWith("birds/magpie/") ||
          relativePath.endsWith(".test.ts")
        );
      });
      expect(forbiddenCheck).toEqual([]);

      [
        "scripts/magpie-eval/innerGrade/innerGrade.ts",
        "scripts/magpie-eval/fixtures/fixtures.test.ts",
        "scripts/magpie-eval/stage/stage.ts",
        "scripts/magpie-eval/campaign/campaign.ts",
        "scripts/magpie-eval/cli/cli.ts",
        "scripts/magpie-eval/report/report.ts",
        "scripts/magpie-eval/relay/relay.ts",
        "evals/magpie/inner/graders/check.mjs",
        "birds/magpie-legacy/src/main.test.ts",
        "packages/core/src/home/home.test.ts",
        "birds/crow/src/main.ts",
      ].forEach((leaked) => {
        expect(() => {
          assertMinimalRuntimeWorkspaceInventory([...files, leaked]);
        }, `expected inventory rejection for ${leaked}`).toThrow();
      });
      expect(() => {
        assertMinimalRuntimeWorkspaceInventory(
          files.filter((relativePath) => {
            return relativePath !== "scripts/magpie-eval/relay/forwarder.ts";
          }),
        );
      }).toThrow(/missing/i);

      await Promise.all([
        symlink(
          join(REPO_ROOT, "node_modules"),
          join(workspaceDir, "node_modules"),
        ),
        symlink(
          join(REPO_ROOT, "packages", "core", "node_modules"),
          join(workspaceDir, "packages", "core", "node_modules"),
        ),
        symlink(
          join(REPO_ROOT, "birds", "magpie-legacy", "node_modules"),
          join(workspaceDir, "birds", "magpie-legacy", "node_modules"),
        ),
      ]);

      const legacyOut = execFileSync(
        process.execPath,
        [
          join(workspaceDir, "birds", "magpie-legacy", "src", "main.ts"),
          "--version",
        ],
        { encoding: "utf8" },
      );
      expect(legacyOut).toContain("0.1.0");

      let bareStderr = "";
      let bareCode = 0;
      try {
        execFileSync(
          process.execPath,
          [
            join(workspaceDir, "scripts", "magpie-eval", "barePi", "main.ts"),
            "--bad",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (error: unknown) {
        const failed = error as { status?: number; stderr?: Buffer | string };
        bareCode = failed.status ?? -1;
        bareStderr = String(failed.stderr ?? "");
      }
      expect(bareCode).toBe(1);
      expect(bareStderr).toContain("bare-pi accepts no arguments");
      expect(bareStderr).not.toContain("ERR_MODULE_NOT_FOUND");

      const forwarderOut = execFileSync(
        process.execPath,
        [
          "-e",
          `import(${JSON.stringify(join(workspaceDir, "scripts", "magpie-eval", "relay", "forwarder.ts"))}).then((m) => { const opts = m.parseForwarderArgs(["--socket", "/run/m2/relay/slot.sock", "--port", "11434"]); process.stdout.write(JSON.stringify(opts)); })`,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(forwarderOut)).toMatchObject({
        socketPath: "/run/m2/relay/slot.sock",
        listenPort: 11434,
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects populated, dotfile, and unreadable --stage-workspace-src destinations while allowing empty dirs", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-stage-ws-dest-")),
    );
    try {
      const populatedDir = join(tempRoot, "populated-dest");
      const nestedFile = join(
        populatedDir,
        "packages",
        "core",
        "src",
        "user-file.ts",
      );
      const staleRootFile = join(populatedDir, "stale.txt");
      await mkdir(dirname(nestedFile), { recursive: true });
      await writeFile(nestedFile, "export const keep = 1;\n", "utf8");
      await writeFile(staleRootFile, "keep-root\n", "utf8");
      const populated = _execStageWorkspaceSrc(populatedDir);
      expect(populated.status).not.toBe(0);
      expect(populated.stderr).toMatch(/empty|non-empty|populated/i);
      expect(await readFile(nestedFile, "utf8")).toBe(
        "export const keep = 1;\n",
      );
      expect(await readFile(staleRootFile, "utf8")).toBe("keep-root\n");
      await expect(lstat(join(populatedDir, "package.json"))).rejects.toThrow();

      const dotfileDir = join(tempRoot, "dotfile-dest");
      await mkdir(dotfileDir, { recursive: true });
      await writeFile(join(dotfileDir, ".keep"), "secret\n", "utf8");
      expect(_execStageWorkspaceSrc(dotfileDir).status).not.toBe(0);
      expect(await readFile(join(dotfileDir, ".keep"), "utf8")).toBe(
        "secret\n",
      );

      const unreadableDir = join(tempRoot, "unreadable-0300-dest");
      await mkdir(unreadableDir, { recursive: true });
      await writeFile(
        join(unreadableDir, "keep.txt"),
        "do-not-touch\n",
        "utf8",
      );
      await chmod(unreadableDir, 0o300);
      let unreadable = { status: 0, stderr: "" };
      try {
        unreadable = _execStageWorkspaceSrc(unreadableDir);
      } finally {
        await chmod(unreadableDir, 0o700);
      }
      expect(unreadable.status).not.toBe(0);
      expect(unreadable.stderr).toMatch(/unreadable|permission denied|verify/i);
      expect(await readFile(join(unreadableDir, "keep.txt"), "utf8")).toBe(
        "do-not-touch\n",
      );
      await expect(
        lstat(join(unreadableDir, "package.json")),
      ).rejects.toThrow();

      const emptyDest = join(tempRoot, "empty-dest");
      await mkdir(emptyDest, { recursive: true });
      expect(_execStageWorkspaceSrc(emptyDest).status).toBe(0);
      const emptyFiles = await _collectRelativeFiles(emptyDest);
      expect(() => {
        return assertMinimalRuntimeWorkspaceInventory(emptyFiles);
      }).not.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
