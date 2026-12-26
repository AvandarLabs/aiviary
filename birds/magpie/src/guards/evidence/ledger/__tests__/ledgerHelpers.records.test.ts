import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../checkpoint/capture.ts";
import { createWorkspace } from "../../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  MAX_CHECK_TAIL_BYTES,
  MAX_LEDGER_LINE_BYTES,
  decodeLedgerLines,
  encodeLedgerRecordLine,
  type CheckResult,
  type End,
} from "../../recordsHelpers/recordsHelpers.ts";
import {
  isFresh,
  openLedger,
  readEvidence,
  type EvidenceRef,
} from "../ledgerHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "./ledgerTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("evidence ledger record validation", () => {
  it("rejects mixed attempts, missing rows, duplicate or trailing End, malformed or torn lines, and another run's file", async () => {
    const selection = declareChecks([
      { id: "first", command: "pnpm test" },
      { id: "second", command: "pnpm type-check" },
    ]);

    const makeCaseEnv = async () => {
      const fixture = await createCheckpointTempFixture();
      await writeFile(join(fixture.cwd, "a.txt"), "a\n", "utf8");
      const workspace = await createWorkspace({
        cwd: fixture.cwd,
        packageDir: fixture.packageDir,
      });
      const checkpoint = await capture(workspace);
      const digest = await checkpoint.tree.scan(selection.declarationDigest);
      const runLine = encodeLedgerRecordLine({
        version: 1,
        type: "run",
        runId: checkpoint.tree.runId,
        cwd: workspace.cwd,
        cwdIdentity: {
          dev: workspace.cwdIdentity.dev.toString(10),
          ino: workspace.cwdIdentity.ino.toString(10),
        },
        sourceMode: checkpoint.tree.sourceMode,
        omissions: { ...checkpoint.tree.omissions },
        manifest: "manifest.json",
        manifestIdentity: {
          dev: checkpoint.tree.manifestIdentity.dev.toString(10),
          ino: checkpoint.tree.manifestIdentity.ino.toString(10),
        },
        manifestSha256: checkpoint.tree.manifestSha256,
        checks: selection.checks.map((check) => {
          return { id: check.id, command: check.command };
        }),
        declarationDigest: selection.declarationDigest,
        startedAt: RUN_STARTED_AT,
      });
      return { workspace, checkpoint, digest, runLine };
    };

    const resultLine = (result: Readonly<CheckResult>): Buffer => {
      return encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ...result,
      });
    };

    const endLine = (end: Readonly<End>): Buffer => {
      return encodeLedgerRecordLine({
        version: 1,
        type: "end",
        ...end,
      });
    };

    // 1. Mixed attempts (attempt 1, attempt 2, then attempt 1).
    const mixedEnv = await makeCaseEnv();
    const mixedRef = await writeCraftedLedger({
      selection,
      workspace: mixedEnv.workspace,
      checkpoint: mixedEnv.checkpoint,
      content: Buffer.concat([
        mixedEnv.runLine,
        resultLine(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "first",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "second",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "first",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          makeOrdinaryResult({
            phase: "completion",
            attempt: 2,
            id: "first",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "second",
            digest: mixedEnv.digest,
            exitCode: 0,
          }),
        ),
        endLine({
          verdict: "verified",
          reason: "ok",
          finalAttempt: 2,
          repairs: 0,
          finalDigest: mixedEnv.digest,
          endedAt: RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(mixedRef)).rejects.toThrow();
    expect(await isFresh(mixedRef)).toBe(false);

    // 2. Missing row in completion paired with verified End.
    const missingEnv = await makeCaseEnv();
    const missingRef = await writeCraftedLedger({
      selection,
      workspace: missingEnv.workspace,
      checkpoint: missingEnv.checkpoint,
      content: Buffer.concat([
        missingEnv.runLine,
        resultLine(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "first",
            digest: missingEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          makeOrdinaryResult({
            phase: "baseline",
            attempt: 0,
            id: "second",
            digest: missingEnv.digest,
            exitCode: 0,
          }),
        ),
        resultLine(
          makeOrdinaryResult({
            phase: "completion",
            attempt: 1,
            id: "first",
            digest: missingEnv.digest,
            exitCode: 0,
          }),
        ),
        endLine({
          verdict: "verified",
          reason: "ok",
          finalAttempt: 1,
          repairs: 0,
          finalDigest: missingEnv.digest,
          endedAt: RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(missingRef)).rejects.toThrow();

    // 3. Duplicate End and trailing row after End.
    const dupEndEnv = await makeCaseEnv();
    const validBody = Buffer.concat([
      dupEndEnv.runLine,
      resultLine(
        makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      resultLine(
        makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "second",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      resultLine(
        makeOrdinaryResult({
          phase: "completion",
          attempt: 1,
          id: "first",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      resultLine(
        makeOrdinaryResult({
          phase: "completion",
          attempt: 1,
          id: "second",
          digest: dupEndEnv.digest,
          exitCode: 0,
        }),
      ),
      endLine({
        verdict: "verified",
        reason: "ok",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: dupEndEnv.digest,
        endedAt: RUN_ENDED_AT,
      }),
    ]);
    const dupEndRef = await writeCraftedLedger({
      selection,
      workspace: dupEndEnv.workspace,
      checkpoint: dupEndEnv.checkpoint,
      content: Buffer.concat([
        validBody,
        endLine({
          verdict: "verified",
          reason: "duplicate",
          finalAttempt: 1,
          repairs: 0,
          finalDigest: dupEndEnv.digest,
          endedAt: RUN_ENDED_AT,
        }),
      ]),
    });
    await expect(readEvidence(dupEndRef)).rejects.toThrow();

    // 4. Torn (missing trailing newline) and malformed lines.
    const tornEnv = await makeCaseEnv();
    const validEndBuffer = Buffer.concat([
      tornEnv.runLine,
      endLine({
        verdict: "unverified",
        reason: "aborted before baseline",
        finalAttempt: 0,
        repairs: 0,
        finalDigest: "unknown",
        endedAt: RUN_ENDED_AT,
      }),
    ]);
    const tornRef = await writeCraftedLedger({
      selection,
      workspace: tornEnv.workspace,
      checkpoint: tornEnv.checkpoint,
      content: validEndBuffer.subarray(0, validEndBuffer.length - 1),
    });
    await expect(readEvidence(tornRef)).rejects.toThrow();

    const malformedEnv = await makeCaseEnv();
    const malformedRef = await writeCraftedLedger({
      selection,
      workspace: malformedEnv.workspace,
      checkpoint: malformedEnv.checkpoint,
      content: Buffer.concat([
        malformedEnv.runLine,
        Buffer.from('{"version":1,"type":"end","extra":true}\n', "utf8"),
      ]),
    });
    await expect(readEvidence(malformedRef)).rejects.toThrow();

    // Invalid UTF-8 and oversized line rejected by decodeLedgerLines.
    expect(() => {
      decodeLedgerLines({ rawBytes: Buffer.from([0xff, 0xfe, 0x0a]) });
    }).toThrow();
    expect(() => {
      decodeLedgerLines({
        rawBytes: Buffer.from(`${"a".repeat(MAX_LEDGER_LINE_BYTES)}\n`, "utf8"),
      });
    }).toThrow();
    expect(() => {
      encodeLedgerRecordLine({
        version: 1,
        type: "result",
        ...makeOrdinaryResult({
          phase: "baseline",
          attempt: 0,
          id: "first",
          digest: malformedEnv.digest,
          exitCode: 0,
          tail: "x".repeat(MAX_CHECK_TAIL_BYTES + 1),
        }),
      });
    }).toThrow();

    // 5. Another run's ledger file fails closed.
    const runA = await makeCaseEnv();
    const runB = await makeCaseEnv();
    const ledgerA = await openLedger({
      selection,
      workspace: runA.workspace,
      checkpoint: runA.checkpoint,
      startedAt: RUN_STARTED_AT,
    });
    await ledgerA.finish({
      verdict: "unverified",
      reason: "stopped",
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: RUN_ENDED_AT,
    });
    const crossRunRef: EvidenceRef = Object.freeze({
      selection,
      workspace: runB.workspace,
      checkpoint: runB.checkpoint,
      startedAt: RUN_STARTED_AT,
      ledgerIdentity: ledgerA.ref.ledgerIdentity,
    });
    await expect(readEvidence(crossRunRef)).rejects.toThrow();
    expect(await isFresh(crossRunRef)).toBe(false);
  });
});
