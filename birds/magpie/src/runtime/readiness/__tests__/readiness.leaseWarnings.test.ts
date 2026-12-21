import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { READINESS_THRESHOLDS, ensureReady } from "../readiness.ts";
import { createReadinessHarness } from "./readinessTestHelpers.ts";

describe("ensureReady complete-phase shortened lease warnings", () => {
  it("warns when chat shortens a previously 30m lease to 5m, even after renewal succeeds", async () => {
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 1_800_000,
    });
    const requestHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const postChatNow = FIXED_NOW_MS + 60_000;
    const shortenedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 300_000,
    });
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 600_000,
    });
    const completeHarness = createReadinessHarness({
      nowMs: postChatNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: renewedTarget }),
        },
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
    expect(completeHarness.warningMessages[0]).toContain("shortened");
    if (completed.ok) {
      expect(completed.value.acquired).toBe(true);
      expect(completed.value.warnings).toEqual(completeHarness.warningMessages);
      expect(completed.value.hasLongerLease).toBe(false);
    }
  });

  it("warns when chat shortens a 12m lease even if post-chat renewal extends past original expiry", async () => {
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 720_000,
    });
    const requestHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const postChatNow = FIXED_NOW_MS + 300_000;
    const shortenedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 300_000,
    });
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 600_000,
    });
    const completeHarness = createReadinessHarness({
      nowMs: postChatNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: renewedTarget }),
        },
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
    if (completed.ok) {
      expect(completed.value.expiresAtMs).toBe(postChatNow + 600_000);
      expect(completed.value.warnings).toEqual(completeHarness.warningMessages);
    }
  });

  it("warns without acquiring when chat shortens a 30m lease to 15m", async () => {
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 1_800_000,
    });
    const requestHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const postChatNow = FIXED_NOW_MS + 60_000;
    const reducedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 900_000,
    });
    const completeHarness = createReadinessHarness({
      nowMs: postChatNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: reducedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: reducedTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const completed = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: completeHarness.dependencies,
    });

    expect(completed.ok).toBe(true);
    expect(completeHarness.calls).not.toContain("acquire");
    expect(completeHarness.warningMessages).toHaveLength(1);
    if (completed.ok) {
      expect(completed.value.hasLongerLease).toBe(true);
      expect(completed.value.warnings).toEqual(completeHarness.warningMessages);
    }
  });

  it("warns when chat reduces an indefinite lease to finite, both with and without renewal", async () => {
    const indefiniteTarget = createResidentTargetObservation({
      expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
    });
    const requestHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: indefiniteTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: indefiniteTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_000,
    });
    const renewedHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: renewedTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const renewedResult = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: renewedHarness.dependencies,
    });
    expect(renewedResult.ok).toBe(true);
    expect(renewedHarness.warningMessages).toHaveLength(1);
    expect(renewedHarness.warningMessages[0]).toContain("indefinite");

    const longFiniteTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 900_000,
    });
    const skippedHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: longFiniteTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: longFiniteTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const skippedResult = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: skippedHarness.dependencies,
    });
    expect(skippedResult.ok).toBe(true);
    expect(skippedHarness.calls).not.toContain("acquire");
    expect(skippedHarness.warningMessages).toHaveLength(1);
    expect(skippedHarness.warningMessages[0]).toContain("indefinite");
  });
});
