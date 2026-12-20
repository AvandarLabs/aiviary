import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { acquireMachineLock } from "../../supervisor/supervisor.ts";
import { executePairs } from "../campaign.ts";
import {
  assertMachineLockClearOrOwned,
  makeSiblingRuntimeDirFromOut,
} from "../recovery.ts";
import {
  buildSyntheticAttempt,
  DIG_A,
  DIG_B,
  getRepoPins,
  makeFakeOllama,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

/** Starts a local HTTP stub server and returns its port and close callback. */
async function _startStubHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address.");
  }
  return {
    port: address.port,
    close: () => {
      return new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    },
  };
}

describe("campaign signal teardown, staged cache, and Ollama drift", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("stops containers before removing scratch and releases lock on SIGINT", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-sigok-")),
    );
    const outSigOk = join(sandbox, "campaign-sig-ok");
    const lockSigOk = join(sandbox, "sig-ok.lock");
    try {
      await seedCalibratedCampaign({ out: outSigOk });
      const events: string[] = [];
      let releaseTeardown: (() => void) | undefined;
      const signalExitCalled: NodeJS.Signals[] = [];
      let scratchDirSeen = "";
      let abortSlot: ((error: Error) => void) | undefined;

      let runPromise: Promise<unknown> | undefined;
      await new Promise<void>((resolveDone) => {
        runPromise = executePairs({
          out: outSigOk,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSigOk,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: (signalName) => {
            signalExitCalled.push(signalName);
            events.push(`exit:${signalName}`);
            abortSlot?.(new Error("interrupted"));
            resolveDone();
          },
          provisionInnerContainer: async (opts) => {
            scratchDirSeen = dirname(opts.workRoot);
            return {
              containerId: "sig-cid-1",
              containerWorkDir: join(opts.workRoot, "fixture-public"),
              relayPort: 19001,
              relayAuthToken: "a".repeat(48),
              projectName: "magpie-inner-sig",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                events.push("cleanup-start");
                const scratchExists = await lstat(scratchDirSeen)
                  .then(() => {
                    return true;
                  })
                  .catch(() => {
                    return false;
                  });
                events.push(`scratch-during-cleanup:${String(scratchExists)}`);
                await new Promise<void>((resolveWait) => {
                  releaseTeardown = resolveWait;
                });
                events.push("cleanup-end");
              },
            };
          },
          invokeRunInner: () => {
            return new Promise<Attempt>((_resolve, reject) => {
              abortSlot = reject;
              queueMicrotask(() => {
                process.emit("SIGINT", "SIGINT");
                process.emit("SIGTERM", "SIGTERM");
                setTimeout(() => {
                  releaseTeardown?.();
                }, 20);
              });
            });
          },
        });
        runPromise.catch(() => {});
      });
      await runPromise?.catch(() => {});

      expect(signalExitCalled).toEqual(["SIGINT"]);
      expect(events).toEqual([
        "cleanup-start",
        "scratch-during-cleanup:true",
        "cleanup-end",
        "exit:SIGINT",
      ]);
      await expect(lstat(scratchDirSeen)).rejects.toThrow();
      await expect(lstat(lockSigOk)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("retains the machine lock when container teardown fails on SIGINT", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-sigfail-")),
    );
    const outSigFail = join(sandbox, "campaign-sig-fail");
    const lockSigFail = join(sandbox, "sig-fail.lock");
    try {
      await seedCalibratedCampaign({ out: outSigFail });
      let abortFailSlot: ((error: Error) => void) | undefined;
      let runPromise: Promise<unknown> | undefined;
      await new Promise<void>((resolveDone) => {
        runPromise = executePairs({
          out: outSigFail,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: lockSigFail,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          onSignalExit: () => {
            abortFailSlot?.(new Error("interrupted"));
            resolveDone();
          },
          provisionInnerContainer: async (opts) => {
            return {
              containerId: "sig-cid-fail",
              containerWorkDir: join(opts.workRoot, "fixture-public"),
              relayPort: 19002,
              relayAuthToken: "b".repeat(48),
              projectName: "magpie-inner-sigfail",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                throw new Error("docker daemon hung during teardown");
              },
            };
          },
          invokeRunInner: () => {
            return new Promise<Attempt>((_resolve, reject) => {
              abortFailSlot = reject;
              queueMicrotask(() => {
                process.emit("SIGINT", "SIGINT");
              });
            });
          },
        });
        runPromise.catch(() => {});
      });
      await runPromise?.catch(() => {});
      expect((await lstat(lockSigFail)).isFile()).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects missing staged cache, invalid Ollama JSON, and conflicting arm pins", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-preflight-")),
    );
    try {
      const outNoCache = join(sandbox, "campaign-no-cache");
      await seedCalibratedCampaign({ out: outNoCache });
      await rm(makeSiblingRuntimeDirFromOut(outNoCache), {
        recursive: true,
        force: true,
      });
      let dispatchedSlots = 0;
      await expect(
        executePairs({
          out: outNoCache,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "no-cache.lock"),
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          runInnerSlot: async (context) => {
            dispatchedSlots += 1;
            return buildSyntheticAttempt({
              campaignId: context.campaignId,
              slot: context.slot,
              configId: context.configId,
              attemptGroup: context.attemptGroup,
              actualOrder: context.actualOrder,
              mode: "pass",
            });
          },
        }),
      ).rejects.toThrow(/staged cache|cache-manifest/i);
      expect(dispatchedSlots).toBe(0);

      const badOllama = await _startStubHttpServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: 12345 }] }));
      });
      try {
        const outBadOllama = join(sandbox, "campaign-bad-ollama");
        await seedCalibratedCampaign({ out: outBadOllama });
        await expect(
          executePairs({
            out: outBadOllama,
            phase: "smoke",
            repoRoot: REPO_ROOT,
            lockPath: join(sandbox, "bad-ollama.lock"),
            upstream: new URL(`http://127.0.0.1:${badOllama.port}`),
            verifyRepoBaseline: verifyCachedBaseline,
          }),
        ).rejects.toThrow(/invalid ollama/i);
      } finally {
        await badOllama.close();
      }

      const outConflict = join(sandbox, "campaign-conflict");
      await seedCalibratedCampaign({ out: outConflict });
      const loaded = await readEvidence(outConflict);
      const bareResource = loaded.resources.find((item) => {
        return item.arm === "bare-pi";
      })!;
      await saveEvidence({
        out: outConflict,
        kind: "resources",
        value: [
          ...loaded.resources,
          { ...bareResource, configId: "e".repeat(64) },
        ],
      });
      await expect(
        executePairs({
          out: outConflict,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "conflict.lock"),
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
        }),
      ).rejects.toThrow(/conflicting.*configId/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("canonicalizes the default machine lock path on macOS", async () => {
    const lock = await acquireMachineLock({ runId: "run-defaultlock01" });
    try {
      expect(lock.lockPath).toBe(await realpath(lock.lockPath));
      await expect(
        assertMachineLockClearOrOwned(undefined, lock),
      ).resolves.toBeUndefined();
    } finally {
      await lock.release();
    }
  });

  it("rejects Ollama digest and active context drift before slot dispatch", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-drift-")),
    );
    const out = join(sandbox, "campaign-drift");
    const lockPath = join(sandbox, "drift.lock");
    let tagsDigest = DIG_A;
    let psContextLength = 131072;
    const stub = await _startStubHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        const payload =
          req.url === "/api/tags"
            ? {
                models: [
                  { name: "inkling-2-mini-128k:latest", digest: tagsDigest },
                ],
              }
            : {
                models: [
                  {
                    name: "inkling-2-mini-128k:latest",
                    digest: tagsDigest,
                    context_length: psContextLength,
                  },
                ],
              };
        res.end(JSON.stringify(payload));
      });
    });
    try {
      await seedCalibratedCampaign({ out });
      let slotDispatches = 0;
      const runSmoke = (): ReturnType<typeof executePairs> => {
        return executePairs({
          out,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          upstream: new URL(`http://127.0.0.1:${stub.port}`),
          verifyRepoBaseline: verifyCachedBaseline,
          runInnerSlot: async (context) => {
            slotDispatches += 1;
            return buildSyntheticAttempt({
              campaignId: context.campaignId,
              slot: context.slot,
              configId: context.configId,
              attemptGroup: context.attemptGroup,
              actualOrder: context.actualOrder,
              mode: "pass",
            });
          },
        });
      };
      await expect(runSmoke()).rejects.toThrow(/digest/i);
      expect(slotDispatches).toBe(0);
      tagsDigest = DIG_B;
      psContextLength = 32768;
      await expect(runSmoke()).rejects.toThrow(/context/i);
      expect(slotDispatches).toBe(0);
    } finally {
      await stub.close();
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
