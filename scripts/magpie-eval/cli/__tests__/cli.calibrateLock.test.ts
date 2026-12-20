import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import { parseEvalArgs, parseEvalEnv, runEval } from "../cli.ts";
import {
  makeCampaign,
  makeResources,
  makeZeroWinAttempt,
} from "./cliTestFixtures.ts";
import {
  captureStreams,
  getPins,
  makeStubProbeRunner,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";

const EXPECTED_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

/** Starts a local fake Ollama server for tags, ps, and SSE responses. */
async function _startFakeOllamaServer(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "inkling-2-mini-128k:latest",
                digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "inkling-2-mini-128k:latest",
                digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
                context_length: 131072,
              },
            ],
          }),
        );
        return;
      }
      const raw = Buffer.concat(chunks);
      const promptTokens = Math.max(10, Math.floor(raw.byteLength / 10));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        [
          'data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n',
          'data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          `data: {"id":"chatcmpl-cal","object":"chat.completion.chunk","created":1,"model":"inkling-2-mini-128k","choices":[],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":1,"total_tokens":${promptTokens + 1}}}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
      );
    });
  });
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

/** Builds a passing `runL2Controls` callback for calibrate lock tests. */
async function _validL2Controls() {
  return {
    modelDigest: EXPECTED_MODEL_DIGEST,
    activeContext: 131072,
    localRoutesOnly: true,
    bareEditToolCall: { editEvents: 1, callStarts: 1 },
    legacyEditToolCall: { editEvents: 1, callStarts: 2 },
    legacyRecallVerified: true,
    legacySessionOnDisk: true,
  };
}

describe("calibrate post-check rollback and machine-wide lock contention", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("keeps L2 pending on final model drift and enforces machine lock across campaigns", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-lockcal-")),
    );
    const outFail = join(sandbox, "campaign-post-fail");
    const outLockA = join(sandbox, "campaign-lock-a");
    const outLockB = join(sandbox, "campaign-lock-b");
    const sharedLockPath = join(sandbox, "shared-machine.lock");
    const ollama = await _startFakeOllamaServer();
    const fakeEnv = parseEvalEnv({
      MAGPIE_OLLAMA_UPSTREAM: `http://127.0.0.1:${ollama.port}`,
    });

    try {
      await saveEvidence({
        out: outFail,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      let observeCalls = 0;
      const failStreams = captureStreams();
      const failExit = await runEval(
        parseEvalArgs(["calibrate", "--out", outFail]),
        {
          repoRoot: REPO_ROOT,
          env: fakeEnv,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          lockPath: join(sandbox, "post-fail.lock"),
          runL2Controls: _validL2Controls,
          observeLoadedModel: async () => {
            observeCalls += 1;
            return observeCalls === 1
              ? { modelDigest: EXPECTED_MODEL_DIGEST, activeContext: undefined }
              : { modelDigest: EXPECTED_MODEL_DIGEST, activeContext: 32768 };
          },
          ...failStreams,
        },
      );
      expect(failExit).toBe(1);
      expect(observeCalls).toBe(2);
      expect(failStreams.stderr.join("")).toMatch(/active context/i);
      const afterFail = await readEvidence(outFail);
      expect(afterFail.campaign.gates.L2).toBe("pending");
      expect(afterFail.campaign.calibrationId).toEqual({ status: "pending" });
      await expect(lstat(join(outFail, "resources.json"))).rejects.toThrow();
      await expect(lstat(join(sandbox, "post-fail.lock"))).rejects.toThrow();

      await saveEvidence({
        out: outLockA,
        kind: "campaign",
        value: {
          ...makeCampaign(pins, {
            L1: "passed",
            L2: "pending",
            L3: "pending",
            L4: "pending",
            L5: "pending",
          }),
          runId: "run-locka01",
        },
      });
      await saveEvidence({
        out: outLockB,
        kind: "campaign",
        value: {
          ...makeCampaign(pins, {
            L1: "passed",
            L2: "pending",
            L3: "pending",
            L4: "pending",
            L5: "pending",
          }),
          runId: "run-lockb02",
        },
      });

      let holdProbeEntered: (() => void) | undefined;
      const probeEntered = new Promise<void>((resolveEntered) => {
        holdProbeEntered = resolveEntered;
      });
      let releaseProbeA: (() => void) | undefined;
      const probeGate = new Promise<void>((resolveRelease) => {
        releaseProbeA = resolveRelease;
      });

      const calAStreams = captureStreams();
      let gatedOnce = false;
      const calAPromise = runEval(
        parseEvalArgs(["calibrate", "--out", outLockA]),
        {
          repoRoot: REPO_ROOT,
          env: fakeEnv,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          lockPath: sharedLockPath,
          observeLoadedModel: async () => {
            return {
              modelDigest: EXPECTED_MODEL_DIGEST,
              activeContext: 131072,
            };
          },
          runL2Controls: _validL2Controls,
          runProbe: await makeStubProbeRunner(async () => {
            if (!gatedOnce) {
              gatedOnce = true;
              holdProbeEntered?.();
              await probeGate;
            }
          }),
          ...calAStreams,
        },
      );

      await probeEntered;
      expect((await lstat(sharedLockPath)).isFile()).toBe(true);

      let calBCalls = 0;
      const calBStreams = captureStreams();
      const calBExit = await runEval(
        parseEvalArgs(["calibrate", "--out", outLockB]),
        {
          repoRoot: REPO_ROOT,
          env: fakeEnv,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          lockPath: sharedLockPath,
          observeLoadedModel: async () => {
            return {
              modelDigest: EXPECTED_MODEL_DIGEST,
              activeContext: 131072,
            };
          },
          runL2Controls: _validL2Controls,
          runProbe: await makeStubProbeRunner(() => {
            calBCalls += 1;
          }),
          ...calBStreams,
        },
      );
      expect(calBExit).toBe(1);
      expect(calBCalls).toBe(0);
      expect(calBStreams.stderr.join("")).toMatch(/lock/i);

      releaseProbeA?.();
      expect(await calAPromise, calAStreams.stderr.join("")).toBe(0);
      await expect(lstat(sharedLockPath)).rejects.toThrow();
    } finally {
      await ollama.close();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 45_000);

  it("rejects recalibration on a populated campaign without overwriting provenance", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-recal-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "cli-recal.lock");
    try {
      const baseCampaign = makeCampaign(pins, {
        L1: "passed",
        L2: "passed",
        L3: "passed",
        L4: "pending",
        L5: "pending",
      });
      const origResources = makeResources(pins);
      const firstSlot = buildSchedule(pins.commonId, { root: REPO_ROOT })[0]!;
      await saveEvidence({ out, kind: "campaign", value: baseCampaign });
      await saveEvidence({ out, kind: "resources", value: origResources });
      await saveEvidence({
        out,
        kind: "attempt",
        value: makeZeroWinAttempt({
          runId: baseCampaign.runId,
          slot: firstSlot,
          pins,
        }),
      });
      let probeInvoked = false;
      const streams = captureStreams();
      const exitCode = await runEval(
        parseEvalArgs(["calibrate", "--out", out]),
        {
          repoRoot: REPO_ROOT,
          lockPath,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          runProbe: await makeStubProbeRunner(() => {
            probeInvoked = true;
          }),
          ...streams,
        },
      );
      expect(exitCode).toBe(1);
      expect(probeInvoked).toBe(false);
      expect(streams.stderr.join("")).toMatch(/recalibrat|populated|scored/i);
      const after = await readEvidence(out);
      expect(after.campaign.calibrationId).toBe(baseCampaign.calibrationId);
      expect(after.resources).toEqual(origResources);
      expect(after.attempts).toHaveLength(1);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
