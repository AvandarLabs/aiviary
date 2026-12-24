import { chmod, open, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  FIXED_NOW,
  pathExists,
  wrapFileHandle,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPendingPlan,
  createPlanHarness,
} from "../../store/__tests__/storeTestHelpers.ts";
import type { PlanStoreIo } from "../../store/store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  DRAFT_FILENAME,
  LOCK_FILENAME,
  MAX_DECISION_BYTES,
} from "../../store/store.constants.ts";
import { readPlan, saveProgress } from "../../store/storeHelpers.ts";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import { decidePlan, revalidatePlan } from "../decisionHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("decision gates, malformed receipts, and clean restart", () => {
  it("rejects early approval, bad digests, replay, abort, and malformed receipts", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({ scope: harness.scope });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });

    // Early approval before draft publication.
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: created,
        decision: "approved",
        digest: "a".repeat(64),
        source: "flag",
      }),
    ).rejects.toThrow(/pending|draft/i);

    const pending = await createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    // Bad or mismatched digest.
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: "b".repeat(64),
        source: "flag",
      }),
    ).rejects.toThrow(/digest/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest: `sha256:${digest}`,
        source: "flag",
      }),
    ).rejects.toThrow(/digest/i);

    // Pre-aborted signal writes nothing.
    const preAborted = new AbortController();
    preAborted.abort(new Error("User cancelled"));
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    const runDir = join(harness.home, "plans", pending.runId);
    expect(await pathExists(join(runDir, DECISION_FILENAME))).toBe(false);
    expect(await pathExists(join(runDir, LOCK_FILENAME))).toBe(false);

    // Mid-operation abort right before link leaves pending plan intact.
    const midAbort = new AbortController();
    const abortDuringTempIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        if (!String(filePath).includes(".decision-")) {
          return handle;
        }
        return wrapFileHandle({
          handle,
          onSync: async () => {
            await handle.sync();
            midAbort.abort(new Error("Ctrl-C during decision"));
          },
        });
      },
    };
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "approved",
        digest,
        source: "terminal",
        signal: midAbort.signal,
        io: abortDuringTempIo,
      }),
    ).rejects.toThrow(/cancel|abort/i);
    expect(await pathExists(join(runDir, DECISION_FILENAME))).toBe(false);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(
      false,
    );

    // Approve once and verify exact receipt fields.
    const approved = await decidePlan({
      scope: harness.scope,
      expected: pending,
      decision: "approved",
      digest,
      source: "flag",
      now: () => {
        return FIXED_NOW;
      },
    });
    expect(approved.state).toBe("approved");
    expect(approved.receipt).toEqual({
      version: 1,
      runId: pending.runId,
      decision: "approved",
      draftSha256: digest,
      workspace: {
        cwd: pending.progress.tree.cwd,
        cwdIdentity: pending.progress.tree.cwdIdentity,
        sourceMode: "plain",
      },
      treeDigest: pending.progress.tree.digest,
      decidedAt: FIXED_NOW,
      source: "flag",
    });

    // Replay attempts fail whether using old pending or approved expected.
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: pending,
        decision: "declined",
        digest,
        source: "terminal",
      }),
    ).rejects.toThrow(/already|stale|--magpie-plan/i);
    await expect(
      decidePlan({
        scope: harness.scope,
        expected: approved,
        decision: "declined",
        digest,
        source: "terminal",
      }),
    ).rejects.toThrow(/already|pending|--magpie-plan/i);

    // Malformed, oversized, duplicate-key, or mismatched receipt never passes.
    const decisionPath = join(runDir, DECISION_FILENAME);
    const validReceiptBytes = await readFile(decisionPath);
    const malformedCases = [
      Buffer.from("not-json\n", "utf8"),
      Buffer.from(
        `{"version":1,"version":1,"runId":"${pending.runId}"}\n`,
        "utf8",
      ),
      Buffer.from(
        `${JSON.stringify({ ...approved.decision, draftSha256: "f".repeat(64) })}\n`,
        "utf8",
      ),
      Buffer.from(
        `${JSON.stringify({ ...approved.decision, reasoning: "leaked" })}\n`,
        "utf8",
      ),
      Buffer.alloc(MAX_DECISION_BYTES + 1, 0x20),
    ];
    for (const badBytes of malformedCases) {
      await writeFile(decisionPath, badBytes, { mode: 0o600 });
      await chmod(decisionPath, 0o600);
      await expect(
        readPlan({ scope: harness.scope, id: pending.runId }),
      ).rejects.toThrow();
    }
    await writeFile(decisionPath, validReceiptBytes, { mode: 0o600 });
    await chmod(decisionPath, 0o600);

    // Deleting draft.json while decision.json remains never yields a receipt.
    await unlink(join(runDir, DRAFT_FILENAME));
    await expect(
      readPlan({ scope: harness.scope, id: pending.runId }),
    ).rejects.toThrow();
  });

  it("preserves prior decisions as history on later drift with no current authorization and supports clean restart", async () => {
    const harness = await createPlanHarness();
    const pending = await createPendingPlan({ scope: harness.scope });
    const digest = pending.draftSha256 ?? "";

    // Approve across a fresh lookup scope (simulating restart).
    const resumedScope = await createPlanningScope({
      cwd: harness.cwd,
      home: harness.home,
      create: false,
    });
    const reopenedPending = await readPlan({
      scope: resumedScope,
      id: pending.runId,
    });
    const approved = await decidePlan({
      scope: resumedScope,
      expected: reopenedPending,
      decision: "approved",
      digest,
      source: "terminal",
      now: () => {
        return FIXED_NOW;
      },
    });
    expect(approved.state).toBe("approved");
    expect(approved.receipt?.decision).toBe("approved");

    // Later workspace drift leaves the prior receipt readable as history,
    // while revalidation fails so there is no current authorization.
    await writeFile(harness.datePath, "return { ok: false }\n", "utf8");
    const historicalScope = await createPlanningScope({
      cwd: harness.cwd,
      home: harness.home,
      create: false,
    });
    const historical = await readPlan({
      scope: historicalScope,
      id: pending.runId,
    });
    expect(historical.state).toBe("approved");
    expect(historical.receipt).toEqual(approved.receipt);
    await expect(
      revalidatePlan({ scope: historicalScope, plan: historical }),
    ).rejects.toThrow(/drift|--magpie-plan/i);

    // Starting a brand-new run succeeds on the updated tree cleanly.
    const restartScope = await createPlanningScope({
      cwd: harness.cwd,
      home: harness.home,
      create: true,
    });
    const freshPending = await createPendingPlan({ scope: restartScope });
    expect(freshPending.runId).not.toBe(pending.runId);
    const freshApproved = await decidePlan({
      scope: restartScope,
      expected: freshPending,
      decision: "approved",
      digest: freshPending.draftSha256 ?? "",
      source: "flag",
    });
    expect(freshApproved.state).toBe("approved");
    expect(freshApproved.receipt?.runId).toBe(freshPending.runId);
    await expect(
      revalidatePlan({ scope: restartScope, plan: freshApproved }),
    ).resolves.toBeUndefined();

    // Historical run remains intact under its own ID.
    const stillHistorical = await readPlan({
      scope: restartScope,
      id: pending.runId,
    });
    expect(stillHistorical.receipt).toEqual(approved.receipt);
  });
});
