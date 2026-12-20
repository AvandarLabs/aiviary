import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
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

/** Creates a gzip tar archive for tar-slip and permission-mask tests. */
async function _makeTestTar(
  outTar: string,
  kind: "abs" | "dotdot" | "symlink-escape" | "world-write",
): Promise<string> {
  const script = [
    "import io, sys, tarfile",
    "out_path, kind = sys.argv[1], sys.argv[2]",
    "with tarfile.open(out_path, 'w:gz') as tf:",
    "  if kind == 'abs':",
    "    info = tarfile.TarInfo('/tmp/magpie-evil.txt')",
    "    data = b'nope'",
    "    info.size = len(data)",
    "    tf.addfile(info, io.BytesIO(data))",
    "  elif kind == 'dotdot':",
    "    info = tarfile.TarInfo('../escape.txt')",
    "    data = b'nope'",
    "    info.size = len(data)",
    "    tf.addfile(info, io.BytesIO(data))",
    "  elif kind == 'symlink-escape':",
    "    info = tarfile.TarInfo('scripts/escape-link')",
    "    info.type = tarfile.SYMTYPE",
    "    info.linkname = '../../outside'",
    "    tf.addfile(info)",
    "  else:",
    "    d = tarfile.TarInfo('scripts')",
    "    d.type = tarfile.DIRTYPE",
    "    d.mode = 0o777",
    "    tf.addfile(d)",
    "    f = tarfile.TarInfo('scripts/plain.txt')",
    "    data = b'hello\\n'",
    "    f.size = len(data)",
    "    f.mode = 0o666",
    "    tf.addfile(f, io.BytesIO(data))",
    "    x = tarfile.TarInfo('scripts/run.sh')",
    "    xdata = b'#!/bin/sh\\n'",
    "    x.size = len(xdata)",
    "    x.mode = 0o777",
    "    tf.addfile(x, io.BytesIO(xdata))",
    "    lnk = tarfile.TarInfo('scripts/safe-link')",
    "    lnk.type = tarfile.SYMTYPE",
    "    lnk.linkname = 'plain.txt'",
    "    tf.addfile(lnk)",
  ].join("\n");
  await execFileAsync("python3", ["-c", script, outTar, kind]);
  return sha256Hex(await readFile(outTar));
}

describe("staged cache archive digest, tar-slip, and manifest security", () => {
  it("verifies archive SHA-256, tar traversal safety, perm masking, and manifest integrity", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-staged-cache-sec-")),
    );
    try {
      const inputs = join(sandbox, "inputs");
      const out = join(sandbox, "campaign");
      await mkdir(join(inputs, "runtime"), { recursive: true, mode: 0o700 });
      await mkdir(join(inputs, "tasks", "constraints-scheduling"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        join(inputs, "tasks", "constraints-scheduling", "instruction.md"),
        "Task.\n",
        { mode: 0o600 },
      );

      const goodTar = join(inputs, "runtime", "workspace.tar.gz");
      const goodSha = await _makeTestTar(goodTar, "world-write");
      await expect(
        preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-cachesec1",
        }),
      ).rejects.toThrow(/digest|sha256|archive/i);
      await expect(
        preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-cachesec1",
          expectedArchiveSha256: {
            "runtime/workspace.tar.gz": "0".repeat(64),
          },
        }),
      ).rejects.toThrow(/digest|sha256|mismatch/i);

      await preparePrivateSiblingStagedCache({
        canonicalInputs: inputs,
        canonicalOut: out,
        runId: "run-cachesec1",
        expectedArchiveSha256: { "runtime/workspace.tar.gz": goodSha },
      });
      const stagedDir = join(makeSiblingRuntimeDirFromOut(out), "staged");
      expect(
        (await lstat(join(stagedDir, "runtime", "workspace", "scripts"))).mode &
          0o777,
      ).toBe(0o755);
      expect(
        (
          await lstat(
            join(stagedDir, "runtime", "workspace", "scripts", "plain.txt"),
          )
        ).mode & 0o777,
      ).toBe(0o644);
      expect(
        (
          await lstat(
            join(stagedDir, "runtime", "workspace", "scripts", "run.sh"),
          )
        ).mode & 0o777,
      ).toBe(0o755);

      const verified = await verifyPrivateSiblingStagedCache({
        stagedCacheDir: stagedDir,
        expectedRunId: "run-cachesec1",
        canonicalOut: out,
      });
      expect(verified.runId).toBe("run-cachesec1");
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-other99",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/runId/i);

      const taskInstr = join(
        stagedDir,
        "tasks",
        "constraints-scheduling",
        "instruction.md",
      );
      await chmod(taskInstr, 0o644);
      await writeFile(taskInstr, "TAMPERED!\n", { mode: 0o644 });
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-cachesec1",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/sha256|hash|mismatch|size|bytes/i);

      const manifestPath = join(stagedDir, "cache-manifest.json");
      await writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          runId: "run-cachesec1",
          entries: {},
          SECRET_CACHE_KEY: "SECRET_CACHE_VAL",
        }),
        { mode: 0o600 },
      );
      let manifestError = "";
      try {
        await verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-cachesec1",
          canonicalOut: out,
        });
      } catch (error: unknown) {
        manifestError = error instanceof Error ? error.message : String(error);
      }
      expect(manifestError).toMatch(/cache-manifest\.json|unknown_key/i);
      expect(manifestError).not.toContain("SECRET_CACHE_KEY");
      expect(manifestError).not.toContain("SECRET_CACHE_VAL");

      await rm(manifestPath, { force: true });
      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-cachesec1",
          canonicalOut: out,
        }),
      ).rejects.toThrow(/cache-manifest\.json|ENOENT/i);

      const badKinds = ["abs", "dotdot", "symlink-escape"] as const;
      for (const kind of badKinds) {
        const evilSha = await _makeTestTar(goodTar, kind);
        await expect(
          preparePrivateSiblingStagedCache({
            canonicalInputs: inputs,
            canonicalOut: out,
            runId: "run-cachesec1",
            expectedArchiveSha256: { "runtime/workspace.tar.gz": evilSha },
          }),
        ).rejects.toThrow(/unsafe|absolute|traversal|symlink|escape/i);
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
