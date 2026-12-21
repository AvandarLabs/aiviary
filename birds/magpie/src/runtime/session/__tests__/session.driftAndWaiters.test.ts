import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
} from "../../__tests__/observations.ts";
import { createSession, createSessionOwner } from "../session.ts";
import { parkPrimaryAndRunDriftedAux } from "./sessionPolicyHelpers.ts";
import { flushMicrotasks, healthyResult, noop } from "./sessionTestHelpers.ts";

function _buildWaiterHandoverProbeScript(
  options: Readonly<{ sessionUrl: string; obsUrl: string }>,
): string {
  return [
    `import { createReadinessCheck, createSession, createSessionOwner } from ${JSON.stringify(options.sessionUrl)};`,
    `import { FIXED_NOW_MS, OBSERVED_CONTEXT_LENGTH, OBSERVED_MODEL_ID, OBSERVED_PINNED_DIGEST, SYNTHETIC_LOADED_SIZE, createAcquireObservation, createConfigurationObservation, createInstalledObservation, createResidentsObservation } from ${JSON.stringify(options.obsUrl)};`,
    `const unhandled = [];`,
    `process.on("unhandledRejection", (err) => { unhandled.push(err instanceof Error ? err.message : String(err)); });`,
    `const target = (ms) => ({ name: OBSERVED_MODEL_ID + ":latest", digest: OBSERVED_PINNED_DIGEST, size: SYNTHETIC_LOADED_SIZE, sizeVram: SYNTHETIC_LOADED_SIZE, contextLength: OBSERVED_CONTEXT_LENGTH, expiresAtMs: FIXED_NOW_MS + ms, isIndefiniteLease: false, runner: "mlx" });`,
    `for (const mode of ["abort", "dispose", "replace"]) {`,
    `  for (let tick = 0; tick <= 16; tick += 1) {`,
    `    let psReads = 0; let trigger;`,
    `    const owner = createSessionOwner();`,
    `    const check = createReadinessCheck({ now: () => FIXED_NOW_MS, ollama: {`,
    `      installed: async () => ({ ok: true, value: createInstalledObservation() }),`,
    `      configuration: async () => ({ ok: true, value: createConfigurationObservation() }),`,
    `      acquire: async () => ({ ok: true, value: createAcquireObservation() }),`,
    `      residents: async () => { psReads += 1; const ms = psReads <= 6 ? 1200000 : 300000; if (psReads === 8) { let c = Promise.resolve(); for (let i = 0; i < tick; i += 1) { c = c.then(() => {}); } c.then(() => trigger()); } return { ok: true, value: createResidentsObservation({ target: target(ms) }) }; },`,
    `    }});`,
    `    const session = createSession({ owner, publish: () => {}, check });`,
    `    const aux = {}; await session.start(); await session.beforeAttempt(); await session.beforeAttempt({ reservationToken: aux });`,
    `    const ac = new AbortController();`,
    `    trigger = () => { if (mode === "abort") ac.abort(new Error("handover cancel")); else if (mode === "dispose") void session.dispose(); else createSession({ owner, publish: () => {}, check }); };`,
    `    let caught = false;`,
    `    try { await session.complete({ verifiedInput: 321, signal: ac.signal }); } catch { caught = true; }`,
    `    if (!caught) { throw new Error("Expected rejection for " + mode + " tick " + tick); }`,
    `    await new Promise((r) => setTimeout(r, 15));`,
    `    await session.dispose();`,
    `  }`,
    `}`,
    `if (unhandled.length > 0) { console.error("UNHANDLED:" + JSON.stringify(unhandled)); process.exit(2); }`,
    `console.log("HANDOVER_OK");`,
  ].join("\n");
}

describe("createSession final-check expiry drift and parked waiter handover", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews solo lease before releasing waiters when final check PS drifts 20m to 5m at fixed clock", async () => {
    const result = await parkPrimaryAndRunDriftedAux({
      finalSteps: [
        { remainingMs: 20 * 60_000 },
        { remainingMs: 5 * 60_000 },
        { remainingMs: 10 * 60_000 },
      ],
    });
    expect(result.finalOps).toContain("acquire");
    expect(result.lastOutcome.ok && result.lastOutcome.resident.acquired).toBe(
      true,
    );
    expect(
      result.firstOutcome.ok && result.firstOutcome.resident.remainingMs,
    ).toBe(600_000);
    expect(result.session.getSnapshot().lastVerifiedInput).toBe(321);
    await result.session.dispose();
  });

  it("latches and rejects waiting completions when 20m-to-5m final renewal fails or misses 9m proof", async () => {
    const failedAcquire = await parkPrimaryAndRunDriftedAux({
      finalSteps: [{ remainingMs: 20 * 60_000 }, { remainingMs: 5 * 60_000 }],
      failAcquire: true,
    });
    expect(failedAcquire.finalOps).toContain("acquire");
    expect(failedAcquire.lastOutcome.ok).toBe(false);
    expect(failedAcquire.firstOutcome.ok).toBe(false);
    expect(
      failedAcquire.session.getSnapshot().lastVerifiedInput,
    ).toBeUndefined();
    await failedAcquire.session.dispose();

    const shortPostAcquire = await parkPrimaryAndRunDriftedAux({
      finalSteps: [
        { remainingMs: 20 * 60_000 },
        { remainingMs: 5 * 60_000 },
        { remainingMs: 539_999 },
      ],
    });
    expect(shortPostAcquire.finalOps).toContain("acquire");
    expect(shortPostAcquire.lastOutcome.ok).toBe(false);
    expect(shortPostAcquire.firstOutcome.ok).toBe(false);
    expect(shortPostAcquire.owner.getFailure()?.code).toBe(
      "post-acquire-proof-failed",
    );
    expect(
      shortPostAcquire.session.getSnapshot().lastVerifiedInput,
    ).toBeUndefined();
    await shortPostAcquire.session.dispose();
  });

  it("latches unsafe-mixed-renewal without acquire when 20m-to-5m final PS has foreign resident", async () => {
    const foreign = [{ name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA }];
    const result = await parkPrimaryAndRunDriftedAux({
      finalSteps: [
        { remainingMs: 20 * 60_000, foreignIdentities: foreign },
        { remainingMs: 5 * 60_000, foreignIdentities: foreign },
      ],
    });
    expect(result.finalOps).not.toContain("acquire");
    expect(result.lastOutcome.ok).toBe(false);
    expect(result.firstOutcome.ok).toBe(false);
    expect(result.owner.getFailure()?.code).toBe("unsafe-mixed-renewal");
    expect(result.session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await result.session.dispose();
  });

  it("relies on authoritative needsRenewal without repeating expiry predicate on 9m post-acquire", async () => {
    const owner = createSessionOwner();
    const auxToken = {};
    let completeCount = 0;
    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        if (request.phase !== "complete") {
          return Promise.resolve(healthyResult());
        }
        completeCount += 1;
        return Promise.resolve(
          completeCount === 1
            ? healthyResult({
                expiresAtMs: FIXED_NOW_MS + 300_000,
                needsRenewal: true,
              })
            : healthyResult({
                expiresAtMs: FIXED_NOW_MS + 540_000,
                acquired: true,
                needsRenewal: false,
              }),
        );
      },
    });
    await session.start();
    await session.beforeAttempt();
    await session.beforeAttempt({ reservationToken: auxToken });
    const waiting = session.complete({ verifiedInput: 412 });
    await flushMicrotasks();
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect((await session.complete({ reservationToken: auxToken })).ok).toBe(
      true,
    );
    expect((await waiting).ok).toBe(true);
    expect(session.getSnapshot().lastVerifiedInput).toBe(412);
    await session.dispose();
  });

  it("fails closed if a renewing complete check still reports needsRenewal true", async () => {
    const owner = createSessionOwner();
    const auxToken = {};
    const session = createSession({
      owner,
      publish: noop,
      check: (request) => {
        if (request.phase !== "complete") {
          return Promise.resolve(healthyResult());
        }
        return Promise.resolve(
          healthyResult({
            expiresAtMs: FIXED_NOW_MS + 300_000,
            needsRenewal: true,
          }),
        );
      },
    });
    await session.start();
    await session.beforeAttempt();
    await session.beforeAttempt({ reservationToken: auxToken });
    const waiting = session.complete({ verifiedInput: 412 });
    await flushMicrotasks();
    const finalOutcome = await session.complete({ reservationToken: auxToken });
    const waitedOutcome = await waiting;
    expect(finalOutcome.ok).toBe(false);
    expect(waitedOutcome.ok).toBe(false);
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    await session.dispose();
  });

  it("produces zero unhandled rejections on caller abort, dispose, or replacement during parked waiter handover", async () => {
    const execFileAsync = promisify(execFile);
    const sessionUrl = pathToFileURL(
      new URL("../session.ts", import.meta.url).pathname,
    ).href;
    const obsUrl = pathToFileURL(
      new URL("../../__tests__/observations.ts", import.meta.url).pathname,
    ).href;
    const script = _buildWaiterHandoverProbeScript({ sessionUrl, obsUrl });
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 15_000 },
    );
    expect(stderr).toBe("");
    expect(stdout.trim()).toBe("HANDOVER_OK");
  });
});
