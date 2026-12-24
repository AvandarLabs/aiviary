import { describe, expect, it } from "vitest";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../../runtime/session/buildStatus.ts";
import { createFakeChild } from "./createFakeChild.ts";
import { openWithHarness } from "./conversationTestHelpers.ts";

describe("planning conversation startup failures", () => {
  it("preserves refusal and remedy text on a fast blocked launch", async () => {
    const harness = createFakeChild();
    const startedAt = Date.now();
    const openPromise = openWithHarness({ harness, startupTimeoutMs: 5_000 });
    harness.emitStderr("❌ magpie: launch was refused\n");
    harness.emitStderr("⚠️ Remove the invalid planning launch flag.\n");
    ["initial", "latched"].forEach((phase) => {
      harness.emitJson({
        type: "extension_ui_request",
        id: `ui-blocked-${phase}`,
        method: "setStatus",
        statusKey: MAGPIE_RUNTIME_STATUS_KEY,
        statusText: "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
      });
    });
    await expect(openPromise).rejects.toThrow("launch was refused");
    await expect(openPromise).rejects.toThrow("Remove the invalid planning");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(harness.sentPrompts).toHaveLength(0);
    expect(harness.sentAborts).toHaveLength(1);
    expect(harness.stdinEnded()).toBe(true);
    expect(harness.isExited()).toBe(true);
  });

  it("preserves a child refusal when readiness times out", async () => {
    const harness = createFakeChild();
    const openPromise = openWithHarness({ harness, startupTimeoutMs: 30 });
    harness.emitStderr("❌ magpie: launch was refused\n");
    await expect(openPromise).rejects.toThrow("launch was refused");
    expect(harness.sentPrompts).toHaveLength(0);
  });

  it("rejects startup timeout, escalates SIGTERM then SIGKILL to process group, and sends zero prompts", async () => {
    const harness = createFakeChild({ autoExitOnStdinEnd: false });
    const openPromise = openWithHarness({
      harness,
      startupTimeoutMs: 30,
      shutdownGraceMs: 25,
      killGraceMs: 25,
      onKillGroup: (_pid, signal) => {
        if (signal === "SIGKILL") {
          harness.finishProcess(null, "SIGKILL");
        }
      },
    });

    await expect(openPromise).rejects.toThrow(/timed out/i);
    expect(harness.sentPrompts).toHaveLength(0);
    expect(harness.stdinEnded()).toBe(true);
    expect(
      harness.signalsReceived.map((entry) => {
        return entry.signal;
      }),
    ).toEqual(["SIGTERM", "SIGKILL"]);
  });
});
