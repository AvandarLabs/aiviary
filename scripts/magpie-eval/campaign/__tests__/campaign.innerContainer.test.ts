import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadFixture, stagePublicFixture } from "../../fixtures/fixtures.ts";
import type { RunInnerOptions } from "../../inner/inner.ts";
import type { RunOuterOptions } from "../../outer/outer.ts";
import { SUPERVISOR_UID_GID } from "../../supervisor/docker.ts";
import type { SupervisorDockerDriver } from "../../supervisor/docker.ts";
import { runSlot } from "../../supervisor/supervisor.ts";
import { executePairs } from "../campaign.ts";
import {
  buildInnerComposeEnv,
  buildInnerComposeOverrideYaml,
  provisionInnerContainer,
} from "../innerContainer.ts";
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

/** Builds a minimal passing `SupervisorDockerDriver` for shared-lock tests. */
function _makeFakeSupervisorDriver(): SupervisorDockerDriver {
  return {
    inspectContainer: async () => {
      return {
        id: "cid-lock-test",
        imageDigest: DIG_A,
        networkMode: "none",
        user: SUPERVISOR_UID_GID,
        privileged: false,
        capDrop: ["ALL"],
        capAdd: [],
        securityOpt: ["no-new-privileges:true"],
        mounts: [
          {
            source: "/var/lib/m2/runtime",
            destination: "/opt/m2/workspace",
            readOnly: true,
          },
          {
            source: "/var/lib/m2/node",
            destination: "/opt/m2/bin",
            readOnly: true,
          },
          {
            source: "slot-relay-lock",
            destination: "/run/m2/relay",
            readOnly: false,
          },
        ],
      };
    },
    verifyWorkerCgroup: async () => {},
    execInWorkerCgroup: () => {
      return { exitPromise: Promise.resolve({ exitCode: 0, signal: null }) };
    },
    freezeWorkerCgroup: async () => {},
    killWorkerCgroup: async () => {
      return { confirmed: true };
    },
    unfreezeWorkerCgroup: async () => {},
  };
}

/** Asserts captured default executor options and Compose invocations. */
function _assertDefaultExecutorWiring(options: {
  capturedInnerOpts: readonly RunInnerOptions[];
  capturedOuterOpts: readonly RunOuterOptions[];
  dockerCalls: ReadonlyArray<{
    argv: readonly string[];
    env: Readonly<Record<string, string>>;
    hasInput: boolean;
  }>;
  lockPath: string;
}): void {
  options.capturedInnerOpts.forEach((opts) => {
    expect(opts.containerId).toBe("task-cid-001");
    expect(opts.containerWorkDir).toBeDefined();
    expect(opts.syncFixtureToContainer).toBeDefined();
    expect(opts.slotOptions?.campaignLock?.lockPath).toBe(options.lockPath);
    expect(opts.slotOptions?.expectedImageDigest).toBe(DIG_A);
    expect(opts.slotOptions?.isolationProfile).toBe("inner");
    expect(opts.slotOptions?.relayListenHost).toBe("0.0.0.0");
    expect(opts.slotOptions?.relayListenPort).toBeGreaterThan(0);
    expect(opts.slotOptions?.relayAuthToken?.length).toBe(48);
    expect(opts.slotOptions?.previouslyWarm).toBe(true);
  });
  options.capturedOuterOpts.forEach((opts) => {
    expect(opts.slotOptions?.campaignLock?.lockPath).toBe(options.lockPath);
    expect(opts.slotOptions?.upstream?.origin).toBe("http://127.0.0.1:11434");
    expect(opts.slotOptions?.ollamaClient).toBeDefined();
    expect(opts.slotOptions?.previouslyWarm).toBe(true);
    expect(opts.uvCacheDir).toContain(join("uv-tools", "harbor-cache"));
  });
  const upSup = options.dockerCalls.filter((call) => {
    return call.argv.includes("up") && call.argv.includes("supervisor");
  });
  const upTask = options.dockerCalls.filter((call) => {
    return call.argv.includes("up") && call.argv.includes("task");
  });
  const down = options.dockerCalls.filter((call) => {
    return call.argv.includes("down") && call.argv.includes("-v");
  });
  const sync = options.dockerCalls.filter((call) => {
    return call.argv.includes("10001:10001") && call.hasInput;
  });
  expect(upSup.length).toBe(2);
  expect(upTask.length).toBe(2);
  expect(down.length).toBe(2);
  expect(sync.length).toBe(2);
  expect(upSup[0]?.env["MAGPIE_TASK_IMAGE"]).toBe(DIG_A);
  expect(upSup[0]?.env["MAGPIE_SUPERVISOR_IMAGE"]).toBe(DIG_B);
}

describe("inner container provisioning and default slot executors", () => {
  beforeAll(async () => {
    await getRepoPins();
  }, 30_000);

  it("provisions, syncs, and tears down isolated inner Compose stacks", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-innerctr-")),
    );
    const out = join(sandbox, "campaign");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await seedCalibratedCampaign({ out });
      const dockerCalls: Array<{
        argv: readonly string[];
        env: Readonly<Record<string, string>>;
        hasInput: boolean;
      }> = [];
      const capturedInnerOpts: RunInnerOptions[] = [];
      const capturedOuterOpts: RunOuterOptions[] = [];
      const summary = await executePairs({
        out,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        upstream: new URL("http://127.0.0.1:11434"),
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        provisionInnerContainer: (opts) => {
          return provisionInnerContainer({
            ...opts,
            execCommand: async (inv) => {
              dockerCalls.push({
                argv: inv.argv,
                env: inv.env,
                hasInput: inv.input !== undefined,
              });
              if (inv.argv.includes("ps") && inv.argv.includes("supervisor")) {
                return { stdout: "sup-cid-001\n", stderr: "" };
              }
              if (inv.argv.includes("ps") && inv.argv.includes("task")) {
                return { stdout: "task-cid-001\n", stderr: "" };
              }
              if (inv.argv.includes("inspect")) {
                return { stdout: "true\n", stderr: "" };
              }
              return { stdout: "", stderr: "" };
            },
          });
        },
        invokeRunInner: async (innerOpts) => {
          capturedInnerOpts.push(innerOpts);
          const fixture = await loadFixture(innerOpts.slot.task, REPO_ROOT);
          await stagePublicFixture({
            fixture,
            destination: innerOpts.containerWorkDir!,
          });
          await innerOpts.syncFixtureToContainer!({
            fixture,
            stagedHostDir: innerOpts.containerWorkDir!,
            containerId: innerOpts.containerId!,
          });
          return buildSyntheticAttempt({
            campaignId: innerOpts.campaignId!,
            slot: innerOpts.slot,
            configId: innerOpts.configId!,
            attemptGroup: innerOpts.attemptGroup!,
            actualOrder: innerOpts.actualOrder!,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        invokeRunOuter: async (outerOpts) => {
          capturedOuterOpts.push(outerOpts);
          return buildSyntheticAttempt({
            campaignId: outerOpts.campaignId!,
            slot: outerOpts.slot,
            configId: outerOpts.configId!,
            attemptGroup: outerOpts.attemptGroup!,
            actualOrder: outerOpts.actualOrder!,
            mode: "pass",
          });
        },
      });
      expect(summary.completedPairs).toBe(2);
      _assertDefaultExecutorWiring({
        capturedInnerOpts,
        capturedOuterOpts,
        dockerCalls,
        lockPath,
      });
      const overrideYaml = buildInnerComposeOverrideYaml();
      expect(overrideYaml).toContain("pull_policy: never");
      expect(overrideYaml).toContain(
        "/app:rw,nosuid,nodev,mode=0755,uid=10001,gid=10001",
      );
      const sampleEnv = buildInnerComposeEnv({
        composeHome: "/tmp/h",
        taskImage: DIG_A,
        supervisorImage: DIG_B,
        stagedRuntime: "/tmp/rt",
        stagedNode: "/tmp/bin",
        arm: "bare-pi",
        upstreamOrigin: "http://127.0.0.1:11434",
        relayPort: 19999,
        relayAuthToken: "a".repeat(48),
      });
      expect(sampleEnv["MAGPIE_RELAY_PORT"]).toBe("19999");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it("cleans up on throw and shares campaignLock with real runSlot", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-camp-lockslot-")),
    );
    const outErr = join(sandbox, "campaign-err");
    const outLock = join(sandbox, "campaign-real-lock");
    const lockPath = join(sandbox, "machine.lock");
    try {
      await seedCalibratedCampaign({ out: outErr });
      let teardownCalled = 0;
      await expect(
        executePairs({
          out: outErr,
          phase: "smoke",
          repoRoot: REPO_ROOT,
          lockPath,
          verifyRepoBaseline: verifyCachedBaseline,
          ollamaClient: makeFakeOllama([]),
          provisionInnerContainer: async () => {
            return {
              containerId: "task-err-cid",
              containerWorkDir: join(sandbox, "unused-work"),
              relayPort: 18888,
              relayAuthToken: "b".repeat(48),
              projectName: "magpie-inner-err",
              syncFixtureToContainer: async () => {},
              cleanup: async () => {
                teardownCalled += 1;
              },
            };
          },
          invokeRunInner: async () => {
            throw new Error("simulated inner slot failure");
          },
        }),
      ).rejects.toThrow("simulated inner slot failure");
      expect(teardownCalled).toBe(1);

      await seedCalibratedCampaign({ out: outLock });
      const fakeDriver = _makeFakeSupervisorDriver();
      let realRunSlotRan = false;
      await executePairs({
        out: outLock,
        phase: "smoke",
        repoRoot: REPO_ROOT,
        lockPath,
        verifyRepoBaseline: verifyCachedBaseline,
        ollamaClient: makeFakeOllama([]),
        provisionInnerContainer: async () => {
          return {
            containerId: "cid-lock-test",
            containerWorkDir: join(sandbox, "unused-lock-work"),
            relayPort: 0,
            relayAuthToken: "c".repeat(48),
            projectName: "magpie-inner-lock",
            syncFixtureToContainer: async () => {},
            cleanup: async () => {},
          };
        },
        invokeRunInner: async (innerOpts) => {
          if (!realRunSlotRan) {
            const slotResult = await runSlot({
              ...innerOpts.slotOptions,
              slot: innerOpts.slot,
              containerId: innerOpts.containerId!,
              input: Buffer.from("Reply OK.", "utf8"),
              startNs: process.hrtime.bigint(),
              driver: fakeDriver,
              skipBaselineVerify: true,
              repoRoot: REPO_ROOT,
            });
            expect(slotResult.stopConfirmed).toBe(true);
            realRunSlotRan = true;
          }
          return buildSyntheticAttempt({
            campaignId: innerOpts.campaignId!,
            slot: innerOpts.slot,
            configId: innerOpts.configId!,
            attemptGroup: innerOpts.attemptGroup!,
            actualOrder: innerOpts.actualOrder!,
            mode: "pass",
          });
        },
        runInnerReport: async () => {
          return { graded: 1, failed: 0, ungraded: 0, stale: 0 };
        },
        invokeRunOuter: async (outerOpts) => {
          return buildSyntheticAttempt({
            campaignId: outerOpts.campaignId!,
            slot: outerOpts.slot,
            configId: outerOpts.configId!,
            attemptGroup: outerOpts.attemptGroup!,
            actualOrder: outerOpts.actualOrder!,
            mode: "pass",
          });
        },
      });
      expect(realRunSlotRan).toBe(true);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
