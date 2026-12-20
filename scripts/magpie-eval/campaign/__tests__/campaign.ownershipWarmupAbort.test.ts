import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { executePairs } from "../campaign.ts";
import {
  buildSyntheticAttempt,
  DIG_B,
  getRepoPins,
  REPO_ROOT,
  seedCalibratedCampaign,
  verifyCachedBaseline,
} from "./campaignTestHelpers.ts";

describe("default Ollama HTTP warm-up abort on SIGINT", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("aborts an in-flight default Ollama HTTP warm-up request on SIGINT (R8-1)", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-own-r8-1-http-")),
    );
    const out = join(sandbox, "campaign-r8-1-http");
    const lockPath = join(sandbox, "r8-1-http.lock");
    let warmRequestReceived = false;
    let warmRequestAbortedOnServer = false;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "inkling-2-mini-128k:latest", digest: DIG_B }],
          }),
        );
        return;
      }
      if (req.url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        warmRequestReceived = true;
        req.on("close", () => {
          if (!res.writableEnded) {
            warmRequestAbortedOnServer = true;
          }
        });
        queueMicrotask(() => {
          process.emit("SIGINT", "SIGINT");
        });
        safetyTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "fallback" }));
          }
        }, 600);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      await new Promise<void>((resolveListen) => {
        server.listen(0, "127.0.0.1", () => {
          resolveListen();
        });
      });
      const address = server.address() as AddressInfo;
      await seedCalibratedCampaign({ out });
      let signalExitFired = false;
      let markSignalExit!: () => void;
      const signalExitDone = new Promise<void>((resolveExit) => {
        markSignalExit = resolveExit;
      });
      const runPromise = executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        upstream: new URL(`http://127.0.0.1:${address.port}`),
        verifyRepoBaseline: verifyCachedBaseline,
        onSignalExit: () => {
          signalExitFired = true;
          markSignalExit();
        },
        runInnerSlot: async (context) => {
          return buildSyntheticAttempt({
            campaignId: context.campaignId,
            slot: context.slot,
            configId: context.configId,
            attemptGroup: context.attemptGroup,
            actualOrder: context.actualOrder,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
      });
      await signalExitDone;
      const summary = await runPromise;
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, 30);
      });
      expect(signalExitFired).toBe(true);
      expect(warmRequestReceived).toBe(true);
      expect(warmRequestAbortedOnServer).toBe(true);
      expect(summary.completedPairs).toBe(0);
      await expect(lstat(lockPath)).rejects.toThrow();
    } finally {
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer);
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
