import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { canonicalizeJson, sha256Hex } from "../../baseline/baseline.ts";
import { getCalibrationIdFromResources } from "../../calibration/calibration.ts";
import { provisionInnerContainer } from "../../campaign/innerContainer.ts";
import {
  makeSiblingRuntimeDirFromOut,
  recoverCampaign,
} from "../../campaign/recovery.ts";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import type { Campaign } from "../../evidence/schemas.ts";
import type { Summary } from "../../report/report.ts";
import { buildSchedule } from "../../schedule/schedule.ts";
import { parseEvalArgs, runEval } from "../cli.ts";
import {
  makeCampaign,
  makeResources,
  makeZeroWinAttempt,
} from "./cliTestFixtures.ts";
import {
  captureStreams,
  getPins,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";

describe("CLI stderr sanitization, tamper detection, and recovery record paths", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("sanitizes sentinel-bearing subprocess stderr across CLI streams and evidence", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-stderr-")),
    );
    const out = join(sandbox, "campaign");
    const sentinel = "SENTINEL_CLI_SUBPROCESS_STDERR_LEAK_773";
    const binDir = join(sandbox, "bin");
    const workDir = join(sandbox, "work");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const fakeDocker = join(binDir, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\necho "${sentinel} ${sandbox}/secret.txt" >&2\nexit 19\n`,
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);
    const seededCampaign = makeCampaign(pins, {
      L1: "passed",
      L2: "passed",
      L3: "pending",
      L4: "pending",
      L5: "pending",
    });
    try {
      await saveEvidence({ out, kind: "campaign", value: seededCampaign });
      await saveEvidence({
        out,
        kind: "resources",
        value: makeResources(pins),
      });
      const stagedDir = join(makeSiblingRuntimeDirFromOut(out), "staged");
      await mkdir(stagedDir, { recursive: true, mode: 0o755 });
      await writeFile(
        join(stagedDir, "cache-manifest.json"),
        `${JSON.stringify({ schemaVersion: 1, runId: seededCampaign.runId, entries: {} }, undefined, 2)}\n`,
        { mode: 0o600 },
      );

      const streams = captureStreams();
      const exitCode = await runEval(parseEvalArgs(["smoke", "--out", out]), {
        repoRoot: REPO_ROOT,
        lockPath: join(sandbox, "stderr.lock"),
        isInteractive: false,
        verifyRepoBaseline: verifyCachedBaseline,
        executePairs: async () => {
          throw Object.assign(
            new Error(`Command failed: docker compose up\n${sentinel}\n`),
            {
              cmd: `docker compose -f ${sandbox}/compose.yaml up`,
              code: 1,
              stderr: `${sentinel}\n`,
            },
          );
        },
        ...streams,
      });
      expect(exitCode).toBe(1);
      expect(streams.stdout.join("")).toBe("");
      const stderrText = streams.stderr.join("");
      expect(stderrText).not.toContain(sentinel);
      expect(stderrText).not.toContain(sandbox);
      expect(stderrText).toMatch(/process_error|subprocess/i);
      expect(stderrText).toMatch(/retry/i);

      const firstSlot = buildSchedule(seededCampaign.contractId, {
        root: REPO_ROOT,
      })[0]!;
      const realStreams = captureStreams();
      const realExit = await runEval(parseEvalArgs(["smoke", "--out", out]), {
        repoRoot: REPO_ROOT,
        lockPath: join(sandbox, "stderr-real.lock"),
        isInteractive: false,
        verifyRepoBaseline: verifyCachedBaseline,
        executePairs: async () => {
          await provisionInnerContainer({
            slot: firstSlot,
            campaign: seededCampaign,
            stagedCacheDir: stagedDir,
            repoRoot: REPO_ROOT,
            workRoot: workDir,
            upstream: new URL("http://127.0.0.1:11434"),
            dockerHost: "unix:///tmp/fake-cli-stderr.sock",
            dockerComposePluginPath: fakeDocker,
            toolPath: `${binDir}:/usr/bin:/bin`,
          });
          throw new Error("unreachable");
        },
        ...realStreams,
      });
      expect(realExit).toBe(1);
      expect(realStreams.stdout.join("")).toBe("");
      const realStderr = realStreams.stderr.join("");
      expect(realStderr).not.toContain(sentinel);
      expect(realStderr).not.toContain(sandbox);
      expect(realStderr).toMatch(/process_error/i);
      expect(realStderr).toMatch(/inner-compose/i);
      expect(realStderr).toMatch(/retry/i);

      const retainedFiles = await readdir(out);
      const retainedContents = await Promise.all(
        retainedFiles.map((file) => {
          return readFile(join(out, file), "utf8");
        }),
      );
      expect(retainedContents.join("\n")).not.toContain(sentinel);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects tampered calibrationId and resource steps on resume and L5 replay", async () => {
    const pins = await getPins();
    const canonicalResources = makeResources(pins);
    const validCalibrationId =
      getCalibrationIdFromResources(canonicalResources);
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-tamper-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "tamper.lock");
    try {
      const baseCampaign: Campaign = {
        ...makeCampaign(pins, {
          L1: "passed",
          L2: "passed",
          L3: "passed",
          L4: "passed",
          L5: "pending",
        }),
        calibrationId: validCalibrationId,
      };
      const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
      await saveEvidence({ out, kind: "campaign", value: baseCampaign });
      await saveEvidence({ out, kind: "resources", value: canonicalResources });
      for (const slot of allSlots) {
        await saveEvidence({
          out,
          kind: "attempt",
          value: makeZeroWinAttempt({ runId: baseCampaign.runId, slot, pins }),
        });
      }

      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).resolves.toBeDefined();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...captureStreams(),
        }),
      ).toBe(0);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("passed");

      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...baseCampaign,
          calibrationId: "0".repeat(64),
          gates: { ...baseCampaign.gates, L5: "pending" },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/calibration/i);
      const zeroIdReplay = captureStreams();
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...zeroIdReplay,
        }),
      ).toBe(1);
      expect(zeroIdReplay.stderr.join("")).toMatch(/calibration/i);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");

      const tamperedConfigResources = canonicalResources.map((item, idx) => {
        return idx === 3 ? { ...item, configId: "f".repeat(64) } : item;
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: tamperedConfigResources,
      });
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...baseCampaign,
          calibrationId: sha256Hex(canonicalizeJson(tamperedConfigResources)),
          gates: { ...baseCampaign.gates, L5: "pending" },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/configId|calibration/i);
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...captureStreams(),
        }),
      ).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");

      const tamperedHashResources = canonicalResources.map((item, idx) => {
        if (idx !== 1) {
          return item;
        }
        return {
          ...item,
          orderedResources: item.orderedResources.map((entry, entryIdx) => {
            return entryIdx === 0
              ? { ...entry, sha256: "e".repeat(64) }
              : entry;
          }),
        };
      });
      await saveEvidence({
        out,
        kind: "resources",
        value: tamperedHashResources,
      });
      await saveEvidence({
        out,
        kind: "campaign",
        value: {
          ...baseCampaign,
          calibrationId: sha256Hex(canonicalizeJson(tamperedHashResources)),
          gates: { ...baseCampaign.gates, L5: "pending" },
        },
      });
      await expect(
        recoverCampaign(out, {
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
        }),
      ).rejects.toThrow(/calibration|orderedResources|step/i);
      expect(
        await runEval(parseEvalArgs(["report", "--out", out]), {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          ...captureStreams(),
        }),
      ).toBe(1);
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects tampered duplicate 1/2 ordinals during L5 replay without promoting L5", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-dupord-")),
    );
    const out = join(sandbox, "campaign");
    try {
      const baseCampaign = makeCampaign(pins, {
        L1: "passed",
        L2: "passed",
        L3: "passed",
        L4: "passed",
        L5: "pending",
      });
      const allSlots = buildSchedule(pins.commonId, { root: REPO_ROOT });
      await saveEvidence({ out, kind: "campaign", value: baseCampaign });
      await saveEvidence({
        out,
        kind: "resources",
        value: makeResources(pins),
      });
      for (const slot of allSlots) {
        const firstArm = slot.pairOrder === "AB" ? "bare-pi" : "magpie-legacy";
        await saveEvidence({
          out,
          kind: "attempt",
          value: {
            ...makeZeroWinAttempt({ runId: baseCampaign.runId, slot, pins }),
            actualOrder: slot.arm === firstArm ? 1 : 2,
          },
        });
      }
      const replayStreams = captureStreams();
      const exitCode = await runEval(parseEvalArgs(["report", "--out", out]), {
        repoRoot: REPO_ROOT,
        isInteractive: false,
        verifyRepoBaseline: verifyCachedBaseline,
        ...replayStreams,
      });
      expect(exitCode).toBe(1);
      const summary = JSON.parse(replayStreams.stdout.join("")) as Summary;
      expect(summary.complete).toBe(false);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("pin_mismatch");
      expect((await readEvidence(out)).campaign.gates.L5).toBe("pending");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
