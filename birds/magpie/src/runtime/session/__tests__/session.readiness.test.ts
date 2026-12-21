import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  createAcquireObservation,
  createConfigurationObservation,
  createInstalledObservation,
  createResidentsObservation,
  createSyntheticAcquirePayload,
} from "../../__tests__/observations.ts";
import { createOllama } from "../../ollama/ollama.ts";
import { READINESS_THRESHOLDS } from "../../readiness/readiness.ts";
import {
  createReadinessCheck,
  createSession,
  createSessionOwner,
} from "../session.ts";
import type { ChildReadinessPhase, SessionFailure } from "../session.ts";
import {
  countGenerateRequests,
  createDeferred,
  createFakeOllamaTransport,
  createJsonResponse,
} from "./sessionTestHelpers.ts";

describe("createSession child readiness integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews before acceptance when long generation shortens lease to 5m via child readiness", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const warnings: string[] = [];
    const acquireStarted = createDeferred<void>();
    const transport = createFakeOllamaTransport({
      expiresAtMs: Date.now() + 600_000,
    });
    const ollama = createOllama({ fetcher: transport.fetcher });
    let disposedCount = 0;

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
      onDispose: async () => {
        disposedCount += 1;
        await ollama.close();
      },
    });

    const started = await session.start();
    expect(started.ok).toBe(true);
    expect(countGenerateRequests(transport.requests)).toBe(0);

    // Advance 2m -> remaining is 8m (<10m) so idle tick renews.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(countGenerateRequests(transport.requests)).toBe(1);

    // Begin generation and advance 6m without any idle heartbeat.
    const beforeSend = await session.beforeAttempt();
    expect(beforeSend.ok).toBe(true);
    const requestCountBeforeLongGen = transport.requests.length;
    await vi.advanceTimersByTimeAsync(360_000);
    expect(transport.requests).toHaveLength(requestCountBeforeLongGen);

    // Chat resets expiry to 5m; defer acquire so renewal precedes acceptance.
    transport.state.expiresAtMs = Date.now() + 300_000;
    transport.state.deferAcquire = true;
    transport.state.onAcquireStarted = () => {
      acquireStarted.resolve();
    };
    let accepted = false;
    const completing = session
      .complete({ verifiedInput: 5120 })
      .then((result) => {
        accepted = result.ok;
        return result;
      });
    await acquireStarted.promise;
    expect(accepted).toBe(false);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB",
    );

    transport.state.expiresAtMs = Date.now() + 600_000;
    transport.state.pendingAcquire?.resolve(
      createJsonResponse({
        payload: createSyntheticAcquirePayload({
          created_at: new Date(Date.now()).toISOString(),
        }),
      }),
    );
    const completed = await completing;
    expect(completed.ok).toBe(true);
    expect(accepted).toBe(true);
    expect(completed.ok && completed.resident.acquired).toBe(true);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 5120/131072 · 22.0 GiB",
    );
    expect(warnings).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    // Natural shutdown sends zero release requests and closes adapter once.
    const requestCountBeforeDispose = transport.requests.length;
    await session.dispose();
    await session.dispose();
    expect(transport.requests).toHaveLength(requestCountBeforeDispose);
    expect(disposedCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("blocks and leaves verified input unchanged when post-chat renewal fails", async () => {
    const owner = createSessionOwner();
    const published: Array<string | undefined> = [];
    const failures: SessionFailure[] = [];
    const transport = createFakeOllamaTransport({
      expiresAtMs: Date.now() + 600_000,
    });
    const ollama = createOllama({ fetcher: transport.fetcher });

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
      }),
      onDispose: () => {
        return ollama.close();
      },
    });

    expect((await session.start()).ok).toBe(true);
    expect((await session.beforeAttempt()).ok).toBe(true);
    transport.state.expiresAtMs = Date.now() + 300_000;
    transport.state.failAcquire = true;

    const failedComplete = await session.complete({ verifiedInput: 6000 });
    expect(failedComplete.ok).toBe(false);
    expect(failures).toHaveLength(1);
    expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
    expect(published.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(vi.getTimerCount()).toBe(0);

    await session.dispose();
  });

  it("preserves a finite 30m pre-existing lease until chat shortens it to 5m", async () => {
    const owner = createSessionOwner();
    const warnings: string[] = [];
    const published: Array<string | undefined> = [];
    const transport = createFakeOllamaTransport({
      expiresAtMs: Date.now() + 1_800_000,
    });
    const ollama = createOllama({ fetcher: transport.fetcher });

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
      onDispose: () => {
        return ollama.close();
      },
    });

    // Finite 30m lease passes start, 2m idle tick, and request with 0 acquires.
    const started = await session.start();
    expect(started.ok).toBe(true);
    expect(started.ok && started.resident.hasLongerLease).toBe(true);
    expect(started.ok && started.resident.isIndefiniteLease).toBe(false);
    expect(countGenerateRequests(transport.requests)).toBe(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(countGenerateRequests(transport.requests)).toBe(0);

    expect((await session.beforeAttempt()).ok).toBe(true);
    expect(countGenerateRequests(transport.requests)).toBe(0);

    // Chat shortens the 30m lease to 5m: complete warns and renews to 10m.
    transport.state.expiresAtMs = Date.now() + 300_000;
    const completed = await session.complete({ verifiedInput: 3072 });
    expect(completed.ok).toBe(true);
    expect(completed.ok && completed.resident.acquired).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("shortened");
    expect(countGenerateRequests(transport.requests)).toBe(1);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 3072/131072 · 22.0 GiB",
    );
    expect(vi.getTimerCount()).toBe(1);

    await session.dispose();
  });

  it("preserves indefinite pre-existing leases, reports chat shortening, and refuses unsafe mixed renewal", async () => {
    const owner = createSessionOwner();
    const warnings: string[] = [];
    const failures: SessionFailure[] = [];
    const published: Array<string | undefined> = [];
    const transport = createFakeOllamaTransport({
      expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      foreignModels: [{ name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA }],
    });
    const ollama = createOllama({ fetcher: transport.fetcher });

    const session = createSession({
      owner,
      publish: (status) => {
        published.push(status);
      },
      onFailure: (failure) => {
        failures.push(failure);
      },
      check: createReadinessCheck({
        ollama,
        now: () => {
          return Date.now();
        },
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
      onDispose: () => {
        return ollama.close();
      },
    });

    // Mixed inventory with indefinite lease passes start/idle without acquire.
    expect((await session.start()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(countGenerateRequests(transport.requests)).toBe(0);

    // Solo target whose indefinite lease shortened to 5m warns and renews.
    transport.state.foreignModels = [];
    expect((await session.beforeAttempt()).ok).toBe(true);
    transport.state.expiresAtMs = Date.now() + 300_000;
    const completed = await session.complete({ verifiedInput: 2048 });
    expect(completed.ok).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("shortened");
    expect(countGenerateRequests(transport.requests)).toBe(1);
    expect(published.at(-1)).toBe(
      "ready · ollama/inkling-2-mini-128k · 2048/131072 · 22.0 GiB",
    );

    // Mixed inventory under 10m remaining fails closed without calling acquire.
    expect((await session.beforeAttempt()).ok).toBe(true);
    transport.state.foreignModels = [
      { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
    ];
    transport.state.expiresAtMs = Date.now() + 300_000;
    const failedComplete = await session.complete({ verifiedInput: 9999 });
    expect(failedComplete.ok).toBe(false);
    expect(countGenerateRequests(transport.requests)).toBe(1);
    expect(failures).toHaveLength(1);
    expect(published.at(-1)).toBe(
      "blocked · ollama/inkling-2-mini-128k · ?/? · ? GiB",
    );
    expect(vi.getTimerCount()).toBe(0);

    await session.dispose();
  });

  it("defensively forbids the launch phase in createReadinessCheck and never cold-loads in child sessions", async () => {
    const acquireCalls: number[] = [];
    const check = createReadinessCheck({
      ollama: {
        installed: () => {
          return Promise.resolve({
            ok: true,
            value: createInstalledObservation(),
          });
        },
        configuration: () => {
          return Promise.resolve({
            ok: true,
            value: createConfigurationObservation(),
          });
        },
        residents: () => {
          return Promise.resolve({
            ok: true,
            value: createResidentsObservation({ target: undefined }),
          });
        },
        acquire: () => {
          acquireCalls.push(1);
          return Promise.resolve({
            ok: true,
            value: createAcquireObservation(),
          });
        },
      },
      now: () => {
        return Date.now();
      },
    });

    const controller = new AbortController();
    expect(() => {
      return check({
        // Bypass literal union to exercise runtime guard against launch phase.
        phase: "launch" as unknown as ChildReadinessPhase,
        signal: controller.signal,
        previous: undefined,
      });
    }).toThrow(/launch/i);

    const startResult = await check({
      phase: "start",
      signal: controller.signal,
      previous: undefined,
    });
    expect(startResult.ok).toBe(false);
    expect(!startResult.ok && startResult.code).toBe("absent-during-session");
    expect(acquireCalls).toEqual([]);
  });
});
