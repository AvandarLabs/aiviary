import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SupervisorDockerDriver } from "../../supervisor/docker.ts";
import type { OllamaResidencyClient } from "../../supervisor/supervisor.ts";
import { runOuter } from "../outer.ts";
import {
  CONFIG_ID,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  makeFakeOuterSlotResult,
  REPO_ROOT,
  RUN_ID,
  sendControl,
  writeHarborTrialOutputs,
} from "./outerTestHelpers.ts";

const PINNED_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

const FAKE_OLLAMA: OllamaResidencyClient = {
  listTags: async () => {
    return [
      { name: "inkling-2-mini-128k:latest", digest: PINNED_MODEL_DIGEST },
    ];
  },
  listRunning: async () => {
    return [
      {
        name: "inkling-2-mini-128k:latest",
        digest: PINNED_MODEL_DIGEST,
        contextLength: 131072,
      },
    ];
  },
  warmModel: async () => {},
};

function makeBaseDriver(
  overrides: Partial<SupervisorDockerDriver>,
): SupervisorDockerDriver {
  return {
    inspectContainer: async (containerId) => {
      return {
        id: containerId,
        imageDigest: `sha256:${"a".repeat(64)}`,
        networkMode: "none",
        user: "",
        privileged: false,
        capDrop: [],
        capAdd: [],
        securityOpt: ["no-new-privileges:true"],
        mounts: [
          {
            source: "/staged/workspace",
            destination: "/opt/m2/workspace",
            readOnly: true,
          },
          {
            source: "/staged/bin",
            destination: "/opt/m2/bin",
            readOnly: true,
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
    ...overrides,
  };
}

describe("outer setup preflight, cancel during preflight, and stale startNs", () => {
  it("runs UID-10001 /app writability preflight during setup and blocks dispatch if read-only", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    try {
      const { taskDir, instructionSha256 } = await createFakeTaskDir(
        tempRoot,
        slot.task,
      );
      const failJobs = join(tempRoot, "jobs-app-ro");
      await mkdir(failJobs, { mode: 0o700 });
      let failExecCalls = 0;
      const checkedContainers: string[] = [];
      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: failJobs,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          verifyWorkerAppWritable: async (containerId) => {
            checkedContainers.push(containerId);
            throw new Error("EACCES: /app is read-only for 10001:10001");
          },
          executeSlot: async () => {
            failExecCalls += 1;
            return makeFakeOuterSlotResult();
          },
          runProcess: async (invocation) => {
            const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
            const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
            const base = {
              token,
              arm: slot.arm,
              model: slot.model,
              containerId: "ctr-app-ro",
            };
            const setupReply = await sendControl(socketPath, {
              op: "setup",
              ...base,
            });
            expect(setupReply).toEqual({
              accepted: false,
              reason: "app_not_writable",
            });
            const runReply = await sendControl(socketPath, {
              op: "run",
              ...base,
              instructionSha256,
              startNs: String(process.hrtime.bigint()),
            });
            expect(runReply.accepted).toBe(false);
            return { exitCode: 1, stdout: "", stderr: "app_not_writable" };
          },
        }),
      ).rejects.toThrow(/validated supervisor dispatch/i);
      expect(checkedContainers).toEqual(["ctr-app-ro"]);
      expect(failExecCalls).toBe(0);

      const okJobs = join(tempRoot, "jobs-app-rw");
      await mkdir(okJobs, { mode: 0o700 });
      const okRow = await runOuter({
        slot,
        taskDir,
        jobs: okJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        verifyWorkerAppWritable: async (containerId) => {
          checkedContainers.push(containerId);
        },
        executeSlot: async () => {
          return makeFakeOuterSlotResult();
        },
        runProcess: async (invocation) => {
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-app-rw",
          };
          const setupReply = await sendControl(socketPath, {
            op: "setup",
            ...base,
          });
          expect(setupReply.accepted).toBe(true);
          const runReply = await sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          expect(runReply.accepted).toBe(true);
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir: okJobs,
            jobName,
            taskName: slot.task,
            reward: "1",
            pytestSummary: "=== 2 passed in 0.10s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(checkedContainers).toEqual(["ctr-app-ro", "ctr-app-rw"]);
      expect(okRow.grade.timedPass).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("blocks worker dispatch when outer cancel fires during preflight", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    try {
      const preflightJobs = join(tempRoot, "jobs-preflight-cancel");
      await mkdir(preflightJobs, { mode: 0o700 });
      let preflightExecCalls = 0;
      let inspectCount = 0;
      let runPhaseStarted = false;
      let inRunInspect: (() => void) | undefined;
      const inRunInspectPromise = new Promise<void>((resolveInspect) => {
        inRunInspect = resolveInspect;
      });
      let releaseRunInspect: (() => void) | undefined;
      const runInspectGate = new Promise<void>((resolveGate) => {
        releaseRunInspect = resolveGate;
      });
      const baseDriver = makeBaseDriver({});
      const preflightDriver = makeBaseDriver({
        inspectContainer: async (containerId) => {
          inspectCount += 1;
          if (inspectCount >= 1 && runPhaseStarted) {
            inRunInspect?.();
            await runInspectGate;
          }
          return baseDriver.inspectContainer(containerId);
        },
        execInWorkerCgroup: () => {
          preflightExecCalls += 1;
          return {
            exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
          };
        },
      });
      const cancelledRow = await runOuter({
        slot,
        taskDir,
        jobs: preflightJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        revokeRelay: () => {
          releaseRunInspect?.();
        },
        slotOptions: {
          driver: preflightDriver,
          ollamaClient: FAKE_OLLAMA,
          relayListenHost: "127.0.0.1",
          lockPath: join(tempRoot, "preflight-cancel.lock"),
          skipBaselineVerify: true,
        },
        runProcess: async (invocation) => {
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-preflight-cancel",
          };
          const setupReply = await sendControl(socketPath, {
            op: "setup",
            ...base,
          });
          expect(setupReply.accepted).toBe(true);
          runPhaseStarted = true;
          const runRequest = sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(process.hrtime.bigint()),
          });
          await inRunInspectPromise;
          const cancelRequest = sendControl(socketPath, {
            op: "cancel",
            ...base,
          });
          await Promise.all([runRequest, cancelRequest]);
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir: preflightJobs,
            jobName,
            taskName: slot.task,
            reward: "0",
            exceptionType: "AgentTimeoutError",
            pytestSummary: "=== 1 failed in 0.10s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(preflightExecCalls).toBe(0);
      expect(cancelledRow.execution.nativeTimeout).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves stale expired Harbor startNs without resetting to now", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    try {
      const expiredJobs = join(tempRoot, "jobs-stale-start");
      await mkdir(expiredJobs, { mode: 0o700 });
      let staleExecCalls = 0;
      const staleRow = await runOuter({
        slot,
        taskDir,
        jobs: expiredJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        slotOptions: {
          driver: makeBaseDriver({
            execInWorkerCgroup: () => {
              staleExecCalls += 1;
              return {
                exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
              };
            },
          }),
          ollamaClient: FAKE_OLLAMA,
          relayListenHost: "127.0.0.1",
          lockPath: join(tempRoot, "stale-start.lock"),
          skipBaselineVerify: true,
        },
        runProcess: async (invocation) => {
          const socketPath = invocation.env.MAGPIE_OUTER_CONTROL_SOCKET ?? "";
          const token = invocation.env.MAGPIE_OUTER_CONTROL_TOKEN ?? "";
          const base = {
            token,
            arm: slot.arm,
            model: slot.model,
            containerId: "ctr-stale-start",
          };
          await sendControl(socketPath, { op: "setup", ...base });
          const expiredStartNs =
            process.hrtime.bigint() -
            BigInt(slot.agentSeconds + 5) * 1_000_000_000n;
          await sendControl(socketPath, {
            op: "run",
            ...base,
            instructionSha256,
            startNs: String(expiredStartNs),
          });
          const jobName =
            invocation.argv[invocation.argv.indexOf("--job-name") + 1] ?? "";
          await writeHarborTrialOutputs({
            jobsDir: expiredJobs,
            jobName,
            taskName: slot.task,
            reward: "0",
            exceptionType: "AgentTimeoutError",
            pytestSummary: "=== 1 failed in 0.10s ===\n",
          });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(staleExecCalls).toBe(0);
      expect(staleRow.execution.supervisorTimeout).toBe(true);
      expect(staleRow.elapsedMs).toBeGreaterThan(slot.agentSeconds * 1000);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
