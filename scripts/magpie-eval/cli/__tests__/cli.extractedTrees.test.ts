import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../baseline/baseline.ts";
import { makeSiblingRuntimeDirFromOut } from "../../campaign/recovery.ts";
import {
  preparePrivateSiblingStagedCache,
  verifyPrivateSiblingStagedCache,
} from "../../stage/stagedCache.ts";

const execFileAsync = promisify(execFile);

/** Builds workspace and uv-tools tarballs and returns their SHA-256 map. */
async function _packExtractedTreeFixtures(
  inputs: string,
  packRoot: string,
): Promise<Record<string, string>> {
  await mkdir(join(inputs, "runtime"), { recursive: true, mode: 0o700 });
  await mkdir(join(inputs, "uv-tools"), { recursive: true, mode: 0o700 });
  await mkdir(join(packRoot, "ws", "scripts"), { recursive: true });
  await writeFile(
    join(packRoot, "ws", "scripts", "entry.ts"),
    "export const ok = true;\n",
    { mode: 0o644 },
  );
  await writeFile(
    join(packRoot, "ws", "scripts", "other.ts"),
    "export const other = 1;\n",
    { mode: 0o644 },
  );
  await symlink("entry.ts", join(packRoot, "ws", "scripts", "entry-link"));
  await execFileAsync("tar", [
    "-czf",
    join(inputs, "runtime", "workspace.tar.gz"),
    "-C",
    join(packRoot, "ws"),
    ".",
  ]);
  await mkdir(join(packRoot, "smevals", "wheels"), { recursive: true });
  await writeFile(
    join(packRoot, "smevals", "wheels", "smevals.whl"),
    "smevals-bytes\n",
    { mode: 0o644 },
  );
  await execFileAsync("tar", [
    "-cf",
    join(inputs, "uv-tools", "smevals-0.2.0.tar"),
    "-C",
    join(packRoot, "smevals"),
    ".",
  ]);
  await mkdir(join(packRoot, "harbor", "wheels"), { recursive: true });
  await writeFile(
    join(packRoot, "harbor", "wheels", "harbor.whl"),
    "harbor-bytes\n",
    { mode: 0o644 },
  );
  await execFileAsync("tar", [
    "-cf",
    join(inputs, "uv-tools", "harbor-0.30.0.tar"),
    "-C",
    join(packRoot, "harbor"),
    ".",
  ]);
  return {
    "runtime/workspace.tar.gz": sha256Hex(
      await readFile(join(inputs, "runtime", "workspace.tar.gz")),
    ),
    "uv-tools/smevals-0.2.0.tar": sha256Hex(
      await readFile(join(inputs, "uv-tools", "smevals-0.2.0.tar")),
    ),
    "uv-tools/harbor-0.30.0.tar": sha256Hex(
      await readFile(join(inputs, "uv-tools", "harbor-0.30.0.tar")),
    ),
  };
}

describe("extracted workspace and uv-tools tree verification", () => {
  it("rejects mutations, truncations, mode or symlink changes, and extra files", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-staged-extracted-")),
    );
    const inputs = join(sandbox, "inputs");
    const out = join(sandbox, "campaign");
    const packRoot = join(sandbox, "pack");
    try {
      const expectedArchiveSha256 = await _packExtractedTreeFixtures(
        inputs,
        packRoot,
      );
      const restageClean = async (): Promise<string> => {
        await preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-treeverify",
          expectedArchiveSha256,
        });
        return join(makeSiblingRuntimeDirFromOut(out), "staged");
      };
      const verifyCache = (stagedDir: string) => {
        return verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-treeverify",
          canonicalOut: out,
        });
      };

      const stagedDir = await restageClean();
      const verified = await verifyCache(stagedDir);
      expect(verified.extractedTrees?.["runtime/workspace"]).toBeDefined();
      expect(verified.extractedTrees?.["uv-tools/smevals-cache"]).toBeDefined();
      expect(verified.extractedTrees?.["uv-tools/harbor-cache"]).toBeDefined();

      const wsEntry = join(
        stagedDir,
        "runtime",
        "workspace",
        "scripts",
        "entry.ts",
      );
      await writeFile(wsEntry, "export const ok = false;\n", { mode: 0o644 });
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      await writeFile(wsEntry, "", { mode: 0o644 });
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      await writeFile(
        join(stagedDir, "runtime", "workspace", "scripts", "extra.ts"),
        "export const pwn = true;\n",
        { mode: 0o644 },
      );
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      await chmod(wsEntry, 0o755);
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      const wsLink = join(
        stagedDir,
        "runtime",
        "workspace",
        "scripts",
        "entry-link",
      );
      await rm(wsLink, { force: true });
      await symlink("other.ts", wsLink);
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      await writeFile(
        join(stagedDir, "uv-tools", "harbor-cache", "wheels", "harbor.whl"),
        "tampered-harbor\n",
        { mode: 0o644 },
      );
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      await writeFile(
        join(stagedDir, "uv-tools", "smevals-cache", "wheels", "smevals.whl"),
        "",
        { mode: 0o644 },
      );
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      await writeFile(
        join(stagedDir, "uv-tools", "harbor-cache", "extra-wheel.whl"),
        "extra\n",
        { mode: 0o644 },
      );
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|tree|mismatch/i,
      );

      await restageClean();
      const manifestPath = join(stagedDir, "cache-manifest.json");
      const rawManifest = JSON.parse(
        await readFile(manifestPath, "utf8"),
      ) as Record<string, unknown>;
      delete rawManifest["extractedTrees"];
      await writeFile(
        manifestPath,
        `${JSON.stringify(rawManifest, undefined, 2)}\n`,
        { mode: 0o600 },
      );
      await expect(verifyCache(stagedDir)).rejects.toThrow(
        /extracted|missing/i,
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
