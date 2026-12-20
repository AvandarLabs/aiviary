import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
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
import { EVAL_PATH } from "../../barePi/barePi.ts";
import { sha256Hex } from "../../baseline/baseline.ts";
import { makeSiblingRuntimeDirFromOut } from "../../campaign/recovery.ts";
import {
  cloneVerifiedUvCacheToScratch,
  preparePrivateSiblingStagedCache,
  verifyPrivateSiblingStagedCache,
} from "../../stage/stagedCache.ts";

const execFileAsync = promisify(execFile);

/** Builds a pure-Python wheel and starts a local PEP 503 simple HTTP index. */
async function _startLocalPypiIndex(pkgDir: string): Promise<{
  indexUrl: string;
  close: () => Promise<void>;
}> {
  const whlName = "magpietool-0.1.0-py3-none-any.whl";
  await mkdir(pkgDir, { recursive: true, mode: 0o700 });
  await execFileAsync("python3", [
    "-c",
    [
      "import sys, zipfile",
      "with zipfile.ZipFile(sys.argv[1], 'w') as zf:",
      "  zf.writestr('magpietool/__init__.py', 'def main():\\n    print(\"magpietool 0.1.0\")\\n')",
      "  zf.writestr('magpietool-0.1.0.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: magpietool\\nVersion: 0.1.0\\n')",
      "  zf.writestr('magpietool-0.1.0.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
      "  zf.writestr('magpietool-0.1.0.dist-info/entry_points.txt', '[console_scripts]\\nmagpietool = magpietool:main\\n')",
      "  zf.writestr('magpietool-0.1.0.dist-info/RECORD', '')",
    ].join("\n"),
    join(pkgDir, whlName),
  ]);
  await writeFile(
    join(pkgDir, "index.html"),
    `<html><body><a href="${whlName}">${whlName}</a></body></html>\n`,
  );
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
    const rel = reqPath.replace(/^\/+/, "");
    const target =
      rel === "simple/magpietool" || rel === "simple/magpietool/"
        ? join(pkgDir, "index.html")
        : rel === `simple/magpietool/${whlName}`
          ? join(pkgDir, whlName)
          : undefined;
    if (target === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    readFile(target)
      .then((bytes) => {
        res.writeHead(200, {
          "content-type": target.endsWith(".html")
            ? "text/html"
            : "application/octet-stream",
        });
        res.end(bytes);
      })
      .catch(() => {
        res.writeHead(500);
        res.end();
      });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address.");
  }
  return {
    indexUrl: `http://127.0.0.1:${address.port}/simple/`,
    close: () => {
      return new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => {
          resolveClose();
        });
      });
    },
  };
}

/** Verifies unsafe uv-tools tar cases are rejected during staging. */
async function _assertBadUvTarsRejected(options: {
  inputs: string;
  out: string;
  smevalsTar: string;
  expectedArchiveSha256: Record<string, string>;
}): Promise<void> {
  const badUvCases: ReadonlyArray<readonly [string, string]> = [
    [
      "non-python target",
      "i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/etc/passwd'; tf.addfile(i)",
    ],
    [
      "dotdot in absolute target",
      "i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/../etc/python3'; tf.addfile(i)",
    ],
    [
      "disallowed member location",
      "i=tarfile.TarInfo('wheels-v8/evil'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/python3'; tf.addfile(i)",
    ],
    [
      "write through allowed python symlink",
      "import io; i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/python3'; tf.addfile(i); f=tarfile.TarInfo('archive-v0/id1/bin/python/pwn'); f.size=3; tf.addfile(f, io.BytesIO(b'pwn'))",
    ],
    [
      "overwrite allowed python symlink",
      "import io; i=tarfile.TarInfo('archive-v0/id1/bin/python'); i.type=tarfile.SYMTYPE; i.linkname='/usr/bin/python3'; tf.addfile(i); f=tarfile.TarInfo('archive-v0/id1/bin/python'); f.size=3; tf.addfile(f, io.BytesIO(b'pwn'))",
    ],
    [
      "relative escape symlink",
      "i=tarfile.TarInfo('archive-v0/id1/link'); i.type=tarfile.SYMTYPE; i.linkname='../../../outside'; tf.addfile(i)",
    ],
  ];
  for (const [, snippet] of badUvCases) {
    await execFileAsync("python3", [
      "-c",
      `import sys, tarfile\nwith tarfile.open(sys.argv[1], 'w') as tf:\n  ${snippet}\n`,
      options.smevalsTar,
    ]);
    await expect(
      preparePrivateSiblingStagedCache({
        canonicalInputs: options.inputs,
        canonicalOut: options.out,
        runId: "run-uvreal1",
        expectedArchiveSha256: {
          ...options.expectedArchiveSha256,
          "uv-tools/smevals-0.2.0.tar": sha256Hex(
            await readFile(options.smevalsTar),
          ),
        },
      }),
    ).rejects.toThrow(/symlink|unsafe|escape|travers/i);
  }
}

describe("real uvx-populated uv-tools cache staging and offline execution", () => {
  it("stages pruned and unpruned uvx caches for offline runs and enforces tar safety", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-uv-tools-real-")),
    );
    const inputs = join(sandbox, "inputs");
    const out = join(sandbox, "campaign");
    const warmUnpruned = join(sandbox, "warm-unpruned");
    const warmPruned = join(sandbox, "warm-pruned");
    const emptyHome = join(sandbox, "empty-home");
    await mkdir(join(inputs, "uv-tools"), { recursive: true, mode: 0o700 });
    await mkdir(join(inputs, "runtime"), { recursive: true, mode: 0o700 });
    await mkdir(warmUnpruned, { recursive: true, mode: 0o700 });
    await mkdir(warmPruned, { recursive: true, mode: 0o700 });
    await mkdir(emptyHome, { recursive: true, mode: 0o700 });

    const pypi = await _startLocalPypiIndex(
      join(sandbox, "pypi-site", "simple", "magpietool"),
    );
    try {
      const baseUvEnv = {
        HOME: emptyHome,
        PATH: process.env["PATH"] ?? EVAL_PATH,
        UV_NO_CONFIG: "1",
        UV_PYTHON_DOWNLOADS: "never",
      };
      await execFileAsync(
        "uvx",
        ["--default-index", pypi.indexUrl, "magpietool@0.1.0"],
        { env: { ...baseUvEnv, UV_CACHE_DIR: warmUnpruned } },
      );
      await execFileAsync(
        "uvx",
        ["--default-index", pypi.indexUrl, "magpietool@0.1.0"],
        { env: { ...baseUvEnv, UV_CACHE_DIR: warmPruned } },
      );
      const { stdout: absLinksRaw } = await execFileAsync("python3", [
        "-c",
        [
          "import os, sys",
          "hits = []",
          "for r, ds, fs in os.walk(sys.argv[1], followlinks=False):",
          "  for n in ds + fs:",
          "    p = os.path.join(r, n)",
          "    if os.path.islink(p) and os.readlink(p).startswith('/'):",
          "      hits.append(os.path.relpath(p, sys.argv[1]))",
          "print('\\n'.join(hits))",
        ].join("\n"),
        warmUnpruned,
      ]);
      expect(absLinksRaw.trim()).toMatch(/^archive-v\d+\/[^/]+\/bin\/python/);

      await rm(join(warmPruned, "environments-v2"), {
        recursive: true,
        force: true,
      });
      await execFileAsync("uv", ["cache", "prune", "--no-config", "-q"], {
        env: { ...baseUvEnv, UV_CACHE_DIR: warmPruned },
      });
      await pypi.close();

      const smevalsTar = join(inputs, "uv-tools", "smevals-0.2.0.tar");
      const harborTar = join(inputs, "uv-tools", "harbor-0.30.0.tar");
      await execFileAsync("tar", ["-cf", smevalsTar, "-C", warmUnpruned, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      await execFileAsync("tar", ["-cf", harborTar, "-C", warmPruned, "."], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      await rm(warmUnpruned, { recursive: true, force: true });
      await rm(warmPruned, { recursive: true, force: true });

      const expectedArchiveSha256 = {
        "uv-tools/smevals-0.2.0.tar": sha256Hex(await readFile(smevalsTar)),
        "uv-tools/harbor-0.30.0.tar": sha256Hex(await readFile(harborTar)),
      };
      await preparePrivateSiblingStagedCache({
        canonicalInputs: inputs,
        canonicalOut: out,
        runId: "run-uvreal1",
        expectedArchiveSha256,
      });
      const stagedDir = join(makeSiblingRuntimeDirFromOut(out), "staged");
      const preRunManifest = await verifyPrivateSiblingStagedCache({
        stagedCacheDir: stagedDir,
        expectedRunId: "run-uvreal1",
        canonicalOut: out,
      });
      expect(
        preRunManifest.extractedTrees?.["uv-tools/smevals-cache"],
      ).toBeDefined();
      expect(
        preRunManifest.extractedTrees?.["uv-tools/harbor-cache"],
      ).toBeDefined();

      const scratchA = join(sandbox, "scratch-uv-a");
      const scratchB = join(sandbox, "scratch-uv-b");
      await mkdir(scratchA, { recursive: true, mode: 0o700 });
      await mkdir(scratchB, { recursive: true, mode: 0o700 });
      const writableUnpruned = await cloneVerifiedUvCacheToScratch({
        stagedCacheDir: stagedDir,
        cacheName: "smevals-cache",
        scratchDir: scratchA,
      });
      const writablePruned = await cloneVerifiedUvCacheToScratch({
        stagedCacheDir: stagedDir,
        cacheName: "harbor-cache",
        scratchDir: scratchB,
      });
      const offlineUnpruned = await execFileAsync(
        "uvx",
        ["--offline", "--default-index", pypi.indexUrl, "magpietool@0.1.0"],
        {
          env: {
            ...baseUvEnv,
            UV_OFFLINE: "1",
            UV_CACHE_DIR: writableUnpruned,
          },
        },
      );
      expect(offlineUnpruned.stdout.trim()).toBe("magpietool 0.1.0");
      const offlinePruned = await execFileAsync(
        "uvx",
        ["--offline", "--default-index", pypi.indexUrl, "magpietool@0.1.0"],
        {
          env: {
            ...baseUvEnv,
            UV_OFFLINE: "1",
            UV_CACHE_DIR: writablePruned,
          },
        },
      );
      expect(offlinePruned.stdout.trim()).toBe("magpietool 0.1.0");

      await expect(
        verifyPrivateSiblingStagedCache({
          stagedCacheDir: stagedDir,
          expectedRunId: "run-uvreal1",
          canonicalOut: out,
        }),
      ).resolves.toMatchObject({ runId: "run-uvreal1" });

      const wsTar = join(inputs, "runtime", "workspace.tar.gz");
      await execFileAsync("python3", [
        "-c",
        [
          "import sys, tarfile",
          "with tarfile.open(sys.argv[1], 'w:gz') as tf:",
          "  info = tarfile.TarInfo('archive-v0/abc123/bin/python')",
          "  info.type = tarfile.SYMTYPE",
          "  info.linkname = '/usr/bin/python3'",
          "  tf.addfile(info)",
        ].join("\n"),
        wsTar,
      ]);
      await expect(
        preparePrivateSiblingStagedCache({
          canonicalInputs: inputs,
          canonicalOut: out,
          runId: "run-uvreal1",
          expectedArchiveSha256: {
            ...expectedArchiveSha256,
            "runtime/workspace.tar.gz": sha256Hex(await readFile(wsTar)),
          },
        }),
      ).rejects.toThrow(/unsafe symlink|escape/i);
      await rm(wsTar, { force: true });

      await _assertBadUvTarsRejected({
        inputs,
        out,
        smevalsTar,
        expectedArchiveSha256,
      });
    } finally {
      await pypi.close().catch(() => {});
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 45_000);
});
