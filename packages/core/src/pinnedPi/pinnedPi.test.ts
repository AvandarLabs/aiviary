import { constants } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { PI_PACKAGE_NAME, runPinnedPi } from "../launch/launch.ts";
import {
  loadPinnedPiInventory,
  PINNED_PI_BIN_PATH,
  PINNED_PI_VERSION,
  resolvePinnedPi,
  verifyPinnedPiDirectory,
} from "./pinnedPi.ts";

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function _copyPiPackage(sourceRoot: string): Promise<string> {
  const container = await _makeTempDir("pinned-pi-copy-");
  const destination = join(container, "pkg");
  await cp(sourceRoot, destination, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (sourcePath) => {
      return sourcePath !== join(sourceRoot, "node_modules");
    },
  });
  return destination;
}

async function _createPathDecoy(): Promise<{
  binDir: string;
  countCalls: () => Promise<number>;
}> {
  const binDir = await _makeTempDir("pinned-pi-decoy-");
  const logPath = join(binDir, "calls.log");
  const scriptPath = join(binDir, "pi");
  await writeFile(
    scriptPath,
    `#!/bin/sh\necho called >> "${logPath}"\nexit 99\n`,
  );
  await chmod(scriptPath, 0o755);
  return {
    binDir,
    countCalls: async () => {
      try {
        const content = await readFile(logPath, "utf8");
        return content.split("\n").filter((line) => {
          return line.length > 0;
        }).length;
      } catch {
        return 0;
      }
    },
  };
}

async function _findFirstChunkPath(packageRoot: string): Promise<string> {
  const chunksDir = join(packageRoot, "dist", "bundle", "chunks");
  const entries = (await readdir(chunksDir)).filter((entry) => {
    return entry.endsWith(".js");
  });
  entries.sort();
  const first = entries[0];
  if (first === undefined) {
    throw new Error("expected at least one bundle chunk");
  }
  return join(chunksDir, first);
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("resolvePinnedPi", () => {
  it("resolves and verifies the installed pinned pi distribution", async () => {
    const decoy = await _createPathDecoy();
    const originalPath = process.env["PATH"];
    process.env["PATH"] =
      originalPath === undefined
        ? decoy.binDir
        : `${decoy.binDir}${delimiter}${originalPath}`;
    try {
      const pinned = await resolvePinnedPi();
      expect(pinned.version).toBe(PINNED_PI_VERSION);
      expect(isAbsolute(pinned.root)).toBe(true);
      expect(isAbsolute(pinned.cliPath)).toBe(true);
      expect(await realpath(pinned.root)).toBe(pinned.root);
      expect(await realpath(pinned.cliPath)).toBe(pinned.cliPath);
      expect(pinned.cliPath).toBe(join(pinned.root, PINNED_PI_BIN_PATH));

      const inventory = await loadPinnedPiInventory();
      expect(inventory.packageName).toBe(PI_PACKAGE_NAME);
      expect(inventory.version).toBe(PINNED_PI_VERSION);
      expect(inventory.binPath).toBe(PINNED_PI_BIN_PATH);
      expect(inventory.tarballIntegrity).toMatch(/^sha512-/);
      const lockfile = await readFile(
        join(REPO_ROOT, "pnpm-lock.yaml"),
        "utf8",
      );
      expect(lockfile).toContain(inventory.tarballIntegrity);
      expect(await decoy.countCalls()).toBe(0);
    } finally {
      if (originalPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = originalPath;
      }
    }
  });

  it("rejects substituted engines before spawn", async () => {
    const pinned = await resolvePinnedPi();
    const inventory = await loadPinnedPiInventory();
    const decoy = await _createPathDecoy();
    const envWithDecoy = {
      ...process.env,
      PATH: `${decoy.binDir}${delimiter}${process.env["PATH"] ?? ""}`,
    };

    const verifyAndRun = async (root: string): Promise<number> => {
      const verified = await verifyPinnedPiDirectory({ root, inventory });
      return runPinnedPi({
        pi: verified,
        args: ["--version"],
        env: envWithDecoy,
        stdio: "ignore",
      });
    };

    const copyRoot = await _copyPiPackage(pinned.root);
    const outsideDir = await _makeTempDir("pinned-pi-outside-");
    const manifestPath = join(copyRoot, "package.json");
    const originalManifest = await readFile(manifestPath);
    const mutateManifest = async (
      field: "name" | "version" | "bin",
      value: unknown,
    ): Promise<void> => {
      const manifest = JSON.parse(originalManifest.toString("utf8")) as Record<
        string,
        unknown
      >;
      manifest[field] = value;
      await writeFile(manifestPath, JSON.stringify(manifest, undefined, 2));
    };

    // 1. Package name changed
    await mutateManifest("name", "@evil/pi-coding-agent");
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/package name/i);
    await writeFile(manifestPath, originalManifest);

    // 2. Package version changed
    await mutateManifest("version", "1.8.1");
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/version/i);
    await writeFile(manifestPath, originalManifest);

    // 3. Entry path changed
    await mutateManifest("bin", { pi: "dist/bundle/evil.js" });
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/bin\.pi/i);
    await writeFile(manifestPath, originalManifest);

    // 4. Chunk bytes changed
    const chunkPath = await _findFirstChunkPath(copyRoot);
    const originalChunk = await readFile(chunkPath);
    const mutatedChunk = Buffer.from(originalChunk);
    mutatedChunk[0] = (mutatedChunk[0] ?? 0) ^ 0xff;
    await writeFile(chunkPath, mutatedChunk);
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/digest mismatch/i);
    await writeFile(chunkPath, originalChunk);

    // 5. Symlink target replacing a file inside the package
    const targetCli = join(copyRoot, PINNED_PI_BIN_PATH);
    const originalCli = await readFile(targetCli);
    const outsideCli = join(outsideDir, "cli.js");
    await writeFile(outsideCli, originalCli);
    await unlink(targetCli);
    await symlink(outsideCli, targetCli);
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/symlink/i);
    await unlink(targetCli);
    await writeFile(targetCli, originalCli);

    // 6. Missing runtime file
    const readmePath = join(copyRoot, "README.md");
    const originalReadme = await readFile(readmePath);
    await unlink(readmePath);
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/missing/i);
    await writeFile(readmePath, originalReadme);

    // 7. Extra runtime file
    const injectedPath = join(copyRoot, "dist", "bundle", "injected.js");
    await writeFile(injectedPath, "evil");
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/unexpected/i);
    await unlink(injectedPath);

    // 8. Symlink directory replacing a directory inside the package
    const schemasDir = join(copyRoot, "schemas");
    const outsideSchemas = join(outsideDir, "schemas");
    await cp(schemasDir, outsideSchemas, { recursive: true });
    await rm(schemasDir, { recursive: true, force: true });
    await symlink(outsideSchemas, schemasDir);
    await expect(verifyAndRun(copyRoot)).rejects.toThrow(/symlink/i);

    // 9. Running verified pi executes the real bin, ignoring PATH decoy
    const exitCode = await verifyAndRun(pinned.root);
    expect(exitCode).toBe(0);
    const decoyCalls = await decoy.countCalls();
    expect(decoyCalls).toBe(0);
  }, 20_000);

  it("ignores installed node_modules links when verifying the package", async () => {
    const pinned = await resolvePinnedPi();
    const inventory = await loadPinnedPiInventory();
    const copyRoot = await _copyPiPackage(pinned.root);
    const fakeDepDir = join(copyRoot, "node_modules", "example-dep");
    await mkdir(fakeDepDir, { recursive: true });
    await writeFile(join(fakeDepDir, "index.js"), "export {};\n");

    const verified = await verifyPinnedPiDirectory({
      root: copyRoot,
      inventory,
    });
    expect(verified.root).toBe(await realpath(copyRoot));
    expect(verified.cliPath).toBe(join(verified.root, PINNED_PI_BIN_PATH));
  });
});
