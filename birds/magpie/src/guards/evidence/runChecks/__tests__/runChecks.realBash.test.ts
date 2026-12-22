import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { isFresh } from "../../ledger/ledgerHelpers.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  readLedgerResults,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks real pi createBashTool integration", () => {
  it("executes real pi createBashTool with real spill retention and real process-group abort", async () => {
    const harness = await createCheckRunHarness({
      checks: [
        {
          id: "noisy-real",
          command: "node -e 'process.stdout.write(\"LINE\\n\".repeat(2500));'",
        },
        { id: "verify-file", command: "grep -qx BEFORE status.txt" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });

    const previousTmpDir = process.env["TMPDIR"];
    process.env["TMPDIR"] = harness.workspace.tmpDir;
    try {
      const baselinePass = await runChecks({
        run: harness.run,
        ledger: harness.ledger,
        phase: "baseline",
        attempt: 0,
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(baselinePass.complete).toBe(true);
      if (!baselinePass.complete) {
        throw new Error(`Real baseline pass failed: ${baselinePass.reason}`);
      }
      expect(baselinePass.results[0]?.exitCode).toBe(0);
      expect(baselinePass.results[0]?.truncated).toBe(true);
      expect(baselinePass.results[0]?.spill.status).toBe("retained");
      if (baselinePass.results[0]?.spill.status === "retained") {
        const retained = await readFile(
          join(
            harness.checkpoint.directory,
            baselinePass.results[0].spill.path,
          ),
          "utf8",
        );
        expect(retained).toBe("LINE\n".repeat(2500));
      }

      const completionPass = await runChecks({
        run: harness.run,
        ledger: harness.ledger,
        phase: "completion",
        attempt: 1,
        ctx,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(completionPass.complete).toBe(true);
      if (!completionPass.complete) {
        throw new Error(
          `Real completion pass failed: ${completionPass.reason}`,
        );
      }
      await harness.ledger.finish({
        verdict: "verified",
        reason: "All checks passed on real bash.",
        finalAttempt: 1,
        repairs: 0,
        finalDigest: completionPass.digest,
        endedAt: "2026-12-21T12:04:00.000Z",
      });
      expect(await isFresh(harness.ledger.ref)).toBe(false);
      expect(harness.ledger.acceptPublication()).toBe(true);
      expect(await isFresh(harness.ledger.ref)).toBe(true);
    } finally {
      if (previousTmpDir === undefined) {
        delete process.env["TMPDIR"];
      } else {
        process.env["TMPDIR"] = previousTmpDir;
      }
    }

    // Real process-group abort cancels promptly without running check 2.
    const abortHarness = await createCheckRunHarness({
      checks: [
        { id: "real-sleep", command: "sleep 30" },
        { id: "after-sleep", command: "test -s status.txt" },
      ],
    });
    const { ctx: abortCtx } = createFakeSafetyContext({
      cwd: abortHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, 150);
    try {
      const abortPass = await runChecks({
        run: abortHarness.run,
        ledger: abortHarness.ledger,
        phase: "baseline",
        attempt: 0,
        ctx: abortCtx,
        signal: controller.signal,
        remainingMs: () => {
          return 60_000;
        },
        isCurrent: () => {
          return true;
        },
      });
      expect(abortPass.complete).toBe(false);
      if (abortPass.complete) {
        throw new Error("Expected real sleep abort to stop pass.");
      }
      expect(abortPass.failureKind).toBe("aborted");
      const rows = await readLedgerResults(abortHarness.ledger.path);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.failureKind).toBe("aborted");
    } finally {
      clearTimeout(timer);
      await abortHarness.ledger.close();
    }
  });
});
