import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { READINESS_THRESHOLDS, ensureReady } from "../readiness.ts";
import { createReadinessHarness } from "./readinessTestHelpers.ts";

describe("ensureReady shortened lease warning boundaries and failures", () => {
  it("does not warn for Magpie's normal 10m lease, unchanged indefinite lease, natural expiry, or non-complete phases", async () => {
    const normalTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_000,
    });
    const normalRequestHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: normalTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: normalTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const normalPreChat = await ensureReady({
      phase: "request",
      dependencies: normalRequestHarness.dependencies,
    });
    expect(normalPreChat.ok).toBe(true);
    if (!normalPreChat.ok) {
      return;
    }

    const postNormalNow = FIXED_NOW_MS + 30_000;
    const resetToFive = createResidentTargetObservation({
      expiresAtMs: postNormalNow + 300_000,
    });
    const renewedToTen = createResidentTargetObservation({
      expiresAtMs: postNormalNow + 600_000,
    });
    const normalCompleteHarness = createReadinessHarness({
      nowMs: postNormalNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: resetToFive }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: resetToFive }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: renewedToTen }),
        },
      ],
      throwOnMemory: true,
    });
    const normalComplete = await ensureReady({
      phase: "complete",
      previous: normalPreChat.value,
      dependencies: normalCompleteHarness.dependencies,
    });
    expect(normalComplete.ok).toBe(true);
    expect(normalCompleteHarness.warningMessages).toEqual([]);

    const longExpiry = FIXED_NOW_MS + 1_800_000;
    const longTarget = createResidentTargetObservation({
      expiresAtMs: longExpiry,
    });
    const longReqHarness = createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
      ],
      throwOnMemory: true,
    });
    const longPreChat = await ensureReady({
      phase: "request",
      dependencies: longReqHarness.dependencies,
    });
    expect(longPreChat.ok).toBe(true);
    if (!longPreChat.ok) {
      return;
    }

    const naturalElapsedNow = FIXED_NOW_MS + 1_500_000;
    const naturalCompleteHarness = createReadinessHarness({
      nowMs: naturalElapsedNow,
      residents: [
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: naturalElapsedNow + 600_000,
            }),
          }),
        },
      ],
      throwOnMemory: true,
    });
    const naturalComplete = await ensureReady({
      phase: "complete",
      previous: longPreChat.value,
      dependencies: naturalCompleteHarness.dependencies,
    });
    expect(naturalComplete.ok).toBe(true);
    expect(naturalCompleteHarness.warningMessages).toEqual([]);

    const idleShorterHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 900_000,
            }),
          }),
        },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 900_000,
            }),
          }),
        },
      ],
      throwOnMemory: true,
    });
    const idleResult = await ensureReady({
      phase: "idle",
      previous: longPreChat.value,
      dependencies: idleShorterHarness.dependencies,
    });
    expect(idleResult.ok).toBe(true);
    expect(idleShorterHarness.warningMessages).toEqual([]);
  });

  it("preserves a longer external lease across a pre-chat check at exact 600000 ms remaining", async () => {
    const expiry = FIXED_NOW_MS + 1_200_000;
    const target = createResidentTargetObservation({ expiresAtMs: expiry });
    const startHarness = createReadinessHarness({
      nowMs: FIXED_NOW_MS,
      residents: [
        { ok: true, value: createResidentsObservation({ target }) },
        { ok: true, value: createResidentsObservation({ target }) },
      ],
      throwOnMemory: true,
    });
    const started = await ensureReady({
      phase: "start",
      dependencies: startHarness.dependencies,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }

    const requestNow = FIXED_NOW_MS + 600_000;
    const requestHarness = createReadinessHarness({
      nowMs: requestNow,
      residents: [
        { ok: true, value: createResidentsObservation({ target }) },
        { ok: true, value: createResidentsObservation({ target }) },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      previous: started.value,
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }
    expect(preChat.value.hasLongerLease).toBe(true);

    const completeNow = requestNow + 1_000;
    const shortened = createResidentTargetObservation({
      expiresAtMs: completeNow + 300_000,
    });
    const renewed = createResidentTargetObservation({
      expiresAtMs: completeNow + 600_000,
    });
    const completeHarness = createReadinessHarness({
      nowMs: completeNow,
      residents: [
        { ok: true, value: createResidentsObservation({ target: shortened }) },
        { ok: true, value: createResidentsObservation({ target: shortened }) },
        { ok: true, value: createResidentsObservation({ target: renewed }) },
      ],
      throwOnMemory: true,
    });
    const completed = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: completeHarness.dependencies,
    });
    expect(completed.ok).toBe(true);
    expect(completeHarness.warningMessages).toHaveLength(1);
  });

  it("emits shortened-lease warning once when foreign resident refuses renewal", async () => {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 1_800_000,
      }),
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: createReadinessHarness({
        residents: [
          { ok: true, value: preObs },
          { ok: true, value: preObs },
        ],
        throwOnMemory: true,
      }).dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const mixedHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 300_000,
            }),
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: mixedHarness.dependencies,
    });
    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    expect(mixedHarness.calls).not.toContain("acquire");
    expect(mixedHarness.warningMessages).toHaveLength(1);
    expect(mixedHarness.warningMessages[0]).toContain("shortened");
  });

  it("emits indefinite shortened-lease warning once when recheck sees foreign resident", async () => {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      }),
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: createReadinessHarness({
        residents: [
          { ok: true, value: preObs },
          { ok: true, value: preObs },
        ],
        throwOnMemory: true,
      }).dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const shortened = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const recheckHarness = createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: shortened }) },
        {
          ok: true,
          value: createResidentsObservation({
            target: shortened,
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: recheckHarness.dependencies,
    });
    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    expect(recheckHarness.warningMessages).toHaveLength(1);
    expect(recheckHarness.warningMessages[0]).toContain("indefinite");
  });
});
