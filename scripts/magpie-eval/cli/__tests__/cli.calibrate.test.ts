import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { saveEvidence } from "../../evidence/evidence.ts";
import { parseEvalArgs, parseEvalEnv, runEval } from "../cli.ts";
import { makeCampaign, makeResources } from "./cliTestFixtures.ts";
import {
  captureStreams,
  DIG_B,
  getPins,
  makeStubProbeRunner,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";

const execFileAsync = promisify(execFile);
const EXPECTED_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

/** Builds a passing `runL2Controls` stub for calibrate CLI tests. */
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

describe("magpie-eval CLI summary sanitization, calibrate checks, and exit codes", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("sanitizes summary errors, enforces cache preflight, wires NO_COLOR, and separates exit 1 vs 2", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-hardening-")),
    );
    const out = join(sandbox, "campaign");
    try {
      let urlError: Error | undefined;
      try {
        parseEvalEnv({ MAGPIE_OLLAMA_UPSTREAM: "not a valid url" });
      } catch (error: unknown) {
        urlError = error instanceof Error ? error : undefined;
      }
      expect(urlError?.cause).toBeInstanceOf(Error);

      await saveEvidence({
        out,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: makeResources(pins),
      });
      await writeFile(
        join(out, "summary.json"),
        JSON.stringify({
          schemaVersion: 1,
          SECRET_SUMMARY_KEY_4411: "SECRET_SUMMARY_VAL_5522",
        }),
        { mode: 0o600 },
      );
      const sumSecretRep = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...sumSecretRep,
        }),
      ).toBe(1);
      expect(sumSecretRep.stderr.join("")).toMatch(/summary\.json/i);
      expect(sumSecretRep.stderr.join("")).not.toContain(
        "SECRET_SUMMARY_KEY_4411",
      );
      expect(sumSecretRep.stderr.join("")).not.toContain(
        "SECRET_SUMMARY_VAL_5522",
      );

      await writeFile(
        join(out, "summary.json"),
        '{ "secret": "CORRUPT_SUMMARY_SECRET_6633"',
        { mode: 0o600 },
      );
      const sumCorruptRep = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...sumCorruptRep,
        }),
      ).toBe(1);
      expect(sumCorruptRep.stderr.join("")).toMatch(/invalid json/i);
      expect(sumCorruptRep.stderr.join("")).not.toContain(
        "CORRUPT_SUMMARY_SECRET_6633",
      );
      await rm(join(out, "summary.json"), { force: true });

      let executePairsCalled = 0;
      const smokeNoCache = captureStreams();
      expect(
        await runEval(parseEvalArgs(["smoke", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          executePairs: async () => {
            executePairsCalled += 1;
            throw new Error("should not reach executePairs");
          },
          ...smokeNoCache,
        }),
      ).toBe(1);
      expect(executePairsCalled).toBe(0);
      expect(smokeNoCache.stderr.join("")).toMatch(
        /staged cache|cache-manifest/i,
      );

      const calOrder: string[] = [];
      let badPrecheckProbeCalls = 0;
      const calBadPre = captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-hardening.lock"),
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          observeLoadedModel: async () => {
            return { modelDigest: DIG_B, activeContext: 32768 };
          },
          runProbe: await makeStubProbeRunner(() => {
            badPrecheckProbeCalls += 1;
          }),
          ...calBadPre,
        }),
      ).toBe(1);
      expect(badPrecheckProbeCalls).toBe(0);
      expect(calBadPre.stderr.join("")).toMatch(/active context|digest/i);

      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath: join(sandbox, "cli-hardening.lock"),
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          observeLoadedModel: async () => {
            calOrder.push("observe-model");
            return {
              modelDigest: EXPECTED_MODEL_DIGEST,
              activeContext: 131072,
            };
          },
          runL2Controls: async () => {
            calOrder.push("run-l2-controls");
            return _validL2Controls();
          },
          runProbe: await makeStubProbeRunner(() => {
            calOrder.push("probe");
          }),
          ...captureStreams(),
        }),
      ).toBe(0);
      expect(calOrder[0]).toBe("observe-model");
      expect(calOrder.at(-1)).toBe("observe-model");

      const ttyCrash = captureStreams();
      expect(
        await runEval(parseEvalArgs([]), {
          repoRoot: REPO_ROOT,
          isInteractive: true,
          selectOption: async () => {
            throw new Error("simulated TTY runtime crash");
          },
          ...ttyCrash,
        }),
      ).toBe(1);
      expect(ttyCrash.stderr.join("")).toContain("simulated TTY runtime crash");
      expect(ttyCrash.stderr.join("")).not.toContain("Usage:");

      const stderrChunks: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        stderrChunks.push(
          typeof chunk === "string"
            ? chunk
            : Buffer.from(chunk).toString("utf8"),
        );
        return true;
      }) as typeof process.stderr.write;
      try {
        expect(
          await runEval(parseEvalArgs(["report", "--out", out]), {
            repoRoot: REPO_ROOT,
            env: parseEvalEnv({ NO_COLOR: "1" }),
            isInteractive: false,
            verifyRepoBaseline: verifyCachedBaseline,
            writeStdout: () => {},
          }),
        ).toBe(1);
      } finally {
        process.stderr.write = origWrite;
      }
      const noColorStderr = stderrChunks.join("");
      expect(noColorStderr.length).toBeGreaterThan(0);
      expect(noColorStderr.includes(`${String.fromCharCode(0x1b)}[`)).toBe(
        false,
      );

      let runtimeFailure: { code?: number; stderr?: string } | undefined;
      try {
        await execFileAsync(process.execPath, [
          join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
          "report",
          "--out",
          join(sandbox, "does-not-exist-campaign"),
        ]);
      } catch (error: unknown) {
        runtimeFailure = error as { code?: number; stderr?: string };
      }
      expect(runtimeFailure?.code).toBe(1);
      expect(runtimeFailure?.stderr ?? "").not.toContain("Usage:");

      let usageFailure: { code?: number; stderr?: string } | undefined;
      try {
        await execFileAsync(process.execPath, [
          join(REPO_ROOT, "scripts", "magpie-eval", "main.ts"),
          "report",
          "--bad-flag",
        ]);
      } catch (error: unknown) {
        usageFailure = error as { code?: number; stderr?: string };
      }
      expect(usageFailure?.code).toBe(2);
      expect(usageFailure?.stderr ?? "").toContain("Usage:");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("allows cold Ollama in calibrate and enforces post-calibration context and digest", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-cold-ollama-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "cli-cold.lock");
    try {
      await saveEvidence({
        out,
        kind: "campaign",
        value: makeCampaign(pins, {
          L1: "passed",
          L2: "pending",
          L3: "pending",
          L4: "pending",
          L5: "pending",
        }),
      });
      let probeRan = false;
      const okStreams = captureStreams();
      const okCode = await runEval(parseEvalArgs(["calibrate", "--out", out]), {
        repoRoot: REPO_ROOT,
        lockPath,
        isInteractive: false,
        verifyRepoBaseline: verifyCachedBaseline,
        observeLoadedModel: async () => {
          return probeRan
            ? { modelDigest: EXPECTED_MODEL_DIGEST, activeContext: 131072 }
            : { modelDigest: EXPECTED_MODEL_DIGEST, activeContext: undefined };
        },
        runL2Controls: _validL2Controls,
        runProbe: await makeStubProbeRunner(() => {
          probeRan = true;
        }),
        ...okStreams,
      });
      expect(okCode, okStreams.stderr.join("")).toBe(0);
      expect(probeRan).toBe(true);

      const stillCold = captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          observeLoadedModel: async () => {
            return {
              modelDigest: EXPECTED_MODEL_DIGEST,
              activeContext: undefined,
            };
          },
          runL2Controls: _validL2Controls,
          runProbe: await makeStubProbeRunner(),
          ...stillCold,
        }),
      ).toBe(1);
      expect(stillCold.stderr.join("")).toMatch(/active context/i);

      let probeRanBadCtx = false;
      const badPostCtx = captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          observeLoadedModel: async () => {
            return probeRanBadCtx
              ? { modelDigest: EXPECTED_MODEL_DIGEST, activeContext: 32768 }
              : {
                  modelDigest: EXPECTED_MODEL_DIGEST,
                  activeContext: undefined,
                };
          },
          runL2Controls: _validL2Controls,
          runProbe: await makeStubProbeRunner(() => {
            probeRanBadCtx = true;
          }),
          ...badPostCtx,
        }),
      ).toBe(1);
      expect(probeRanBadCtx).toBe(true);
      expect(badPostCtx.stderr.join("")).toMatch(/active context/i);

      let probeCallsBadDigest = 0;
      const badDigest = captureStreams();
      expect(
        await runEval(parseEvalArgs(["calibrate", "--out", out]), {
          repoRoot: REPO_ROOT,
          lockPath,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          observeLoadedModel: async () => {
            return { modelDigest: DIG_B, activeContext: undefined };
          },
          runL2Controls: _validL2Controls,
          runProbe: await makeStubProbeRunner(() => {
            probeCallsBadDigest += 1;
          }),
          ...badDigest,
        }),
      ).toBe(1);
      expect(probeCallsBadDigest).toBe(0);
      expect(badDigest.stderr.join("")).toMatch(/digest/i);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
