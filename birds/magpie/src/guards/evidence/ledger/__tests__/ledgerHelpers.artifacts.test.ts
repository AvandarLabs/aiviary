import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { isFresh, openLedger, readEvidence } from "../ledgerHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger pending and published artifact verification", () => {
  it("verifyPending validates open dirs, manifest, and spills before finish without writing End", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const spillsDir = join(checkpoint.directory, "spills");
    await mkdir(spillsDir, { mode: 0o700 });
    const spillRel = "spills/bash-11223344556677881122334455667788.log";
    const spillAbs = join(checkpoint.directory, spillRel);
    const spillBytes = Buffer.from("pending spill ok\n", "utf8");
    await writeFile(spillAbs, spillBytes, { mode: 0o600 });
    await chmod(spillAbs, 0o600);
    const spillStats = await lstat(spillAbs, { bigint: true });

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: spillRel,
          identity: {
            dev: spillStats.dev.toString(10),
            ino: spillStats.ino.toString(10),
          },
          byteLength: spillBytes.byteLength,
          sha256: createHash("sha256").update(spillBytes).digest("hex"),
        },
      }),
    );

    await expect(ledger.verifyPending()).resolves.toBeUndefined();
    // Ledger remains open and unfinalized (no End row yet).
    await expect(readEvidence(ledger.ref)).rejects.toThrow();

    // Tampering retained spill fails verifyPending before End is committed.
    const tamperHandle = await open(spillAbs, "r+");
    try {
      const forged = Buffer.from("TAMPERED spill!!\n", "utf8");
      await tamperHandle.write(forged, 0, forged.byteLength, 0);
    } finally {
      await tamperHandle.close();
    }
    await expect(ledger.verifyPending()).rejects.toThrow(/SHA-256|digest/i);
    await ledger.close();
  });

  it("verifyPublishedArtifacts confirms manifest, ledger, and retained spills identity/size and rejects loss or swap", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const checkpoint = await capture(workspace);
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    const spillsDir = join(checkpoint.directory, "spills");
    await mkdir(spillsDir, { mode: 0o700 });
    const spillRel = "spills/bash-22334455667788992233445566778899.log";
    const spillAbs = join(checkpoint.directory, spillRel);
    const spillBytes = Buffer.from("artifact spill ok\n", "utf8");
    await writeFile(spillAbs, spillBytes, { mode: 0o600 });
    await chmod(spillAbs, 0o600);
    const spillStats = await lstat(spillAbs, { bigint: true });

    const ledger = await openLedger({
      selection,
      workspace,
      checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    expect(ledger.acceptPublication()).toBe(false);
    await ledger.append(
      makeOrdinaryResult({
        phase: "baseline",
        attempt: 0,
        id: "unit",
        digest,
        exitCode: 0,
      }),
    );
    await ledger.append(
      makeOrdinaryResult({
        phase: "completion",
        attempt: 1,
        id: "unit",
        digest,
        exitCode: 0,
        truncated: true,
        spill: {
          status: "retained",
          path: spillRel,
          identity: {
            dev: spillStats.dev.toString(10),
            ino: spillStats.ino.toString(10),
          },
          byteLength: spillBytes.byteLength,
          sha256: createHash("sha256").update(spillBytes).digest("hex"),
        },
      }),
    );
    await ledger.finish({
      verdict: "verified",
      reason: "All checks passed.",
      finalAttempt: 1,
      repairs: 0,
      finalDigest: digest,
      endedAt: RUN_ENDED_AT,
    });
    expect(await isFresh(ledger.ref)).toBe(false);
    await expect(ledger.verifyPublishedArtifacts()).resolves.toBeUndefined();

    // Removing the retained spill fails verifyPublishedArtifacts immediately.
    await unlink(spillAbs);
    await expect(ledger.verifyPublishedArtifacts()).rejects.toThrow();

    // Recreating the spill with identical bytes on a new inode still fails.
    await writeFile(spillAbs, spillBytes, { mode: 0o600 });
    await chmod(spillAbs, 0o600);
    await expect(ledger.verifyPublishedArtifacts()).rejects.toThrow(
      /identity/i,
    );
  });

  it("verifyPublishedArtifacts rejects persistent same-length in-place content mutation of manifest, ledger, and retained spill", async () => {
    const selection = declareChecks([{ id: "unit", command: "pnpm test" }]);

    const flipOneByteInPlacePreservingTimes = async (
      filePath: string,
    ): Promise<void> => {
      const beforeStats = await lstat(filePath);
      const original = await readFile(filePath);
      const handle = await open(filePath, "r+");
      try {
        const replacement = Buffer.from([original[0] === 0x7b ? 0x20 : 0x7b]);
        await handle.write(replacement, 0, 1, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await utimes(filePath, beforeStats.atime, beforeStats.mtime);
    };

    const createFinishedWithSpill = async () => {
      const fixture = await createCheckpointTempFixture();
      await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
      const workspace = await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      });
      const checkpoint = await capture(workspace);
      const digest = await checkpoint.tree.scan(selection.declarationDigest);
      const spillsDir = join(checkpoint.directory, "spills");
      await mkdir(spillsDir, { mode: 0o700 });
      const spillRel = "spills/bash-33445566778899003344556677889900.log";
      const spillAbs = join(checkpoint.directory, spillRel);
      const spillBytes = Buffer.from("same-length spill body\n", "utf8");
      await writeFile(spillAbs, spillBytes, { mode: 0o600 });
      await chmod(spillAbs, 0o600);
      const spillStats = await lstat(spillAbs, { bigint: true });
      const ledger = await openLedger({
        selection,
        workspace,
        checkpoint,
        startedAt: RUN_STARTED_AT,
      });
      await ledger.append(
        makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "unit",
          digest,
          exitCode: 0,
        }),
      );
      await ledger.append(
        makeOrdinaryResult({
          phase: "completion",
          attempt: 1,
          id: "unit",
          digest,
          exitCode: 0,
          truncated: true,
          spill: {
            status: "retained",
            path: spillRel,
            identity: {
              dev: spillStats.dev.toString(10),
              ino: spillStats.ino.toString(10),
            },
            byteLength: spillBytes.byteLength,
            sha256: createHash("sha256").update(spillBytes).digest("hex"),
          },
        }),
      );
      await ledger.finish({
        verdict: "verified",
        reason: "All checks passed.",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: digest,
        endedAt: RUN_ENDED_AT,
      });
      return {
        ledger,
        manifestPath: join(checkpoint.directory, "manifest.json"),
        spillPath: spillAbs,
      };
    };

    const ledgerCase = await createFinishedWithSpill();
    await flipOneByteInPlacePreservingTimes(ledgerCase.ledger.path);
    await expect(ledgerCase.ledger.verifyPublishedArtifacts()).rejects.toThrow(
      /SHA-256|digest/i,
    );

    const manifestCase = await createFinishedWithSpill();
    await flipOneByteInPlacePreservingTimes(manifestCase.manifestPath);
    await expect(
      manifestCase.ledger.verifyPublishedArtifacts(),
    ).rejects.toThrow(/SHA-256|digest/i);

    const spillCase = await createFinishedWithSpill();
    await flipOneByteInPlacePreservingTimes(spillCase.spillPath);
    await expect(spillCase.ledger.verifyPublishedArtifacts()).rejects.toThrow(
      /SHA-256|digest/i,
    );
  });
});
