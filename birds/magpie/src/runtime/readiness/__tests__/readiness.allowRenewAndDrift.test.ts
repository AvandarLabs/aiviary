import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { READINESS_THRESHOLDS, ensureReady } from "../readiness.ts";
import {
  createExpiryDriftHarness,
  createReadinessHarness,
  verify20mPreChatSnapshot,
} from "./readinessTestHelpers.ts";

describe("ensureReady allowRenew suppression and skip-renewal drift", () => {
  it("skips acquire when allowRenew is false for a healthy 5m solo resident", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(true);
    expect(harness.calls).not.toContain("acquire");
    if (result.ok) {
      expect(result.value.acquired).toBe(false);
      expect(result.value.remainingMs).toBe(300_000);
    }
  });

  it("fails closed without acquire when allowRenew is false and lease is under 2m", async () => {
    const nearExpiry = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 90_000,
    });
    const harness = createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: nearExpiry }) },
        { ok: true, value: createResidentsObservation({ target: nearExpiry }) },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      dependencies: harness.dependencies,
    });
    expect(result.ok).toBe(false);
    expect(harness.calls).not.toContain("acquire");
    expect(!result.ok && result.code).toBe("final-proof-failed");
  });

  it("fails closed without acquire when allowRenew is false and foreign models coexist under 10m", async () => {
    const mixedTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: mixedTarget,
            foreignIdentities: [
              { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      dependencies: harness.dependencies,
    });
    expect(result.ok).toBe(false);
    expect(harness.calls).not.toContain("acquire");
    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
  });

  it("marks needsRenewal when allowRenew is false on a healthy 5m solo resident", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "complete",
      allowRenew: false,
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(true);
    expect(harness.calls).not.toContain("acquire");
    if (result.ok) {
      expect(result.value.needsRenewal).toBe(true);
      expect(result.value.remainingMs).toBe(300_000);
    }
  });

  it("emits shortened-lease warning on active request-phase unsafe-mixed-renewal failure", async () => {
    const preSnapshot = await verify20mPreChatSnapshot();
    expect(preSnapshot).toBeDefined();
    const mixedHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 300_000,
            }),
            foreignIdentities: [
              { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      previous: preSnapshot,
      dependencies: mixedHarness.dependencies,
    });

    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    expect(mixedHarness.calls).not.toContain("acquire");
    expect(mixedHarness.warningMessages).toHaveLength(1);
    expect(mixedHarness.warningMessages[0]).toContain("shortened");
  });

  it("defers shortened-lease warning when active request-phase overlap succeeds", async () => {
    const preSnapshot = await verify20mPreChatSnapshot();
    expect(preSnapshot).toBeDefined();
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const overlapHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      previous: preSnapshot,
      dependencies: overlapHarness.dependencies,
    });

    expect(result.ok).toBe(true);
    expect(overlapHarness.calls).not.toContain("acquire");
    expect(overlapHarness.warningMessages).toEqual([]);
  });

  it("renews a solo target when skip-renewal final PS shows expiry drifted from 20m to 5m at fixed clock", async () => {
    const harness = createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      postAcquireExpiryMs: FIXED_NOW_MS + 600_000,
    });
    const result = await ensureReady({
      phase: "complete",
      dependencies: harness.dependencies,
    });
    expect(harness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
      "acquire",
      "residents",
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.acquired).toBe(true);
      expect(result.value.remainingMs).toBe(600_000);
      expect(result.value.needsRenewal).toBe(false);
    }
  });

  it("enforces the 9m post-acquire proof rule when skip-renewal drift triggers solo renewal", async () => {
    const harness = createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      postAcquireExpiryMs: FIXED_NOW_MS + 539_999,
    });
    const result = await ensureReady({
      phase: "complete",
      dependencies: harness.dependencies,
    });
    expect(harness.calls).toContain("acquire");
    expect(!result.ok && result.code).toBe("post-acquire-proof-failed");
  });

  it("fails when skip-renewal drift triggers solo renewal and acquire fails", async () => {
    const harness = createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      failAcquire: true,
    });
    const result = await ensureReady({
      phase: "complete",
      dependencies: harness.dependencies,
    });
    expect(harness.calls).toContain("acquire");
    expect(!result.ok && result.code).toBe("ollama-error");
  });

  it.each([true, false])(
    "fails unsafe-mixed-renewal without acquire when skip-renewal PS drifts 20m to 5m with unchanged foreign model (allowRenew=%s)",
    async (allowRenew) => {
      const harness = createExpiryDriftHarness({
        initialExpiryMs: FIXED_NOW_MS + 1_200_000,
        driftedExpiryMs: FIXED_NOW_MS + 300_000,
        foreignIdentities: [
          { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
        ],
      });
      const result = await ensureReady({
        phase: "complete",
        allowRenew,
        dependencies: harness.dependencies,
      });
      expect(harness.calls).not.toContain("acquire");
      expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    },
  );

  it("renews and warns once when skip-renewal PS shortens an indefinite lease to 5m on complete", async () => {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      }),
    });
    const pre = await ensureReady({
      phase: "request",
      dependencies: createReadinessHarness({
        residents: [
          { ok: true, value: preObs },
          { ok: true, value: preObs },
        ],
        throwOnMemory: true,
      }).dependencies,
    });
    expect(pre.ok).toBe(true);
    const harness = createExpiryDriftHarness({
      initialExpiryMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      postAcquireExpiryMs: FIXED_NOW_MS + 600_000,
    });
    const result = await ensureReady({
      phase: "complete",
      previous: pre.ok ? pre.value : undefined,
      dependencies: harness.dependencies,
    });
    expect(result.ok).toBe(true);
    expect(harness.calls).toContain("acquire");
    expect(harness.warningMessages).toHaveLength(1);
    expect(harness.warningMessages[0]).toContain("indefinite");
    if (result.ok) {
      expect(result.value.acquired).toBe(true);
      expect(result.value.needsRenewal).toBe(false);
    }
  });

  it("marks needsRenewal on 20m-to-5m drift with allowRenew false and rejects below 2m", async () => {
    const deferredHarness = createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
    });
    const deferred = await ensureReady({
      phase: "complete",
      allowRenew: false,
      dependencies: deferredHarness.dependencies,
    });
    expect(deferredHarness.calls).not.toContain("acquire");
    expect(deferred.ok).toBe(true);
    if (deferred.ok) {
      expect(deferred.value.acquired).toBe(false);
      expect(deferred.value.needsRenewal).toBe(true);
    }

    const tooShortHarness = createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 90_000,
    });
    const tooShort = await ensureReady({
      phase: "complete",
      allowRenew: false,
      dependencies: tooShortHarness.dependencies,
    });
    expect(tooShortHarness.calls).not.toContain("acquire");
    expect(!tooShort.ok && tooShort.code).toBe("final-proof-failed");
  });
});
