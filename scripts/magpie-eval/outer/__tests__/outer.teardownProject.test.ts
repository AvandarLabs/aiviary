import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  confirmOuterProjectContainersDeleted,
  runOuter,
  sanitizeHarborComposeProjectName,
} from "../outer.ts";
import {
  CONFIG_ID,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  makeFakeOuterSlotResult,
  REPO_ROOT,
  RUN_ID,
} from "./outerTestHelpers.ts";

describe("outer Compose project tracking and teardown latching", () => {
  it("tracks native Harbor Compose project and confirms deletion of main and sidecars", async () => {
    expect(
      sanitizeHarborComposeProjectName("Constraints-Scheduling__AbC1234__env"),
    ).toBe("constraints-scheduling__abc1234__env");
    expect(sanitizeHarborComposeProjectName("_leading.bad")).toBe(
      "0_leading-bad",
    );

    const composeText = await readFile(
      join(REPO_ROOT, "evals", "magpie", "outer", "compose.yaml"),
      "utf8",
    );
    expect(composeText).toContain("dev.avandar.magpie.outer_slot");
    expect(composeText).toContain("MAGPIE_OUTER_SLOT_ID");

    const tempRoot = await createOuterTempRoot();
    try {
      const jobsDir = join(tempRoot, "jobs-confirm");
      const jobName = "outer-r1-01-constraints-scheduling-bare-pi";
      await mkdir(join(jobsDir, jobName, "constraints-scheduling__AbC1234"), {
        recursive: true,
        mode: 0o700,
      });
      const liveContainers = new Map<
        string,
        { slotToken: string; project: string }
      >([
        [
          "ctr-main",
          {
            slotToken: "magpie-outer-11223344",
            project: "constraints-scheduling__abc1234__env",
          },
        ],
        [
          "ctr-loopback",
          {
            slotToken: "magpie-outer-11223344",
            project: "constraints-scheduling__abc1234__env",
          },
        ],
        [
          "ctr-forwarder",
          {
            slotToken: "magpie-outer-11223344",
            project: "constraints-scheduling__abc1234__env",
          },
        ],
      ]);
      const removedIds: string[] = [];
      const makeMockDocker = (survivingId?: string) => {
        return async (argv: readonly string[]): Promise<string> => {
          if (argv[0] === "ps") {
            const filterIndex = argv.indexOf("--filter");
            const filter =
              filterIndex >= 0 ? (argv[filterIndex + 1] ?? "") : "";
            const matched: string[] = [];
            liveContainers.forEach((meta, containerId) => {
              if (
                filter ===
                  `label=dev.avandar.magpie.outer_slot=${meta.slotToken}` ||
                filter === `label=com.docker.compose.project=${meta.project}`
              ) {
                matched.push(containerId);
              }
            });
            return matched.join("\n");
          }
          if (argv[0] === "rm") {
            argv.slice(2).forEach((containerId) => {
              removedIds.push(containerId);
              if (containerId !== survivingId) {
                liveContainers.delete(containerId);
              }
            });
            return "";
          }
          if (argv[0] === "inspect") {
            return "constraints-scheduling__abc1234__env\n";
          }
          return "";
        };
      };

      await confirmOuterProjectContainersDeleted({
        slotToken: "magpie-outer-11223344",
        jobName,
        jobsDir,
        containerId: "ctr-main",
        execDocker: makeMockDocker(),
      });
      expect(removedIds.sort()).toEqual([
        "ctr-forwarder",
        "ctr-loopback",
        "ctr-main",
      ]);

      liveContainers.set("ctr-forwarder-stuck", {
        slotToken: "magpie-outer-11223344",
        project: "constraints-scheduling__abc1234__env",
      });
      await expect(
        confirmOuterProjectContainersDeleted({
          slotToken: "magpie-outer-11223344",
          jobName,
          jobsDir,
          execDocker: makeMockDocker("ctr-forwarder-stuck"),
        }),
      ).rejects.toThrow(/stop_unconfirmed/i);

      const slot = firstOuterSlot();
      const { taskDir } = await createFakeTaskDir(tempRoot, slot.task);
      const abortJobs = join(tempRoot, "jobs-abort-project");
      await mkdir(abortJobs, { mode: 0o700 });
      const abortController = new AbortController();
      let registeredTeardown: (() => Promise<void>) | undefined;
      let registeredToken = "";
      let envToken = "";
      let confirmCalls = 0;
      let shouldFailConfirm = false;
      let markRunnerStarted!: () => void;
      const runnerStarted = new Promise<void>((resolvePromise) => {
        markRunnerStarted = resolvePromise;
      });

      const runPromise = runOuter({
        slot,
        taskDir,
        jobs: abortJobs,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        signal: abortController.signal,
        onTeardownRegistered: (teardown, metadata) => {
          registeredTeardown = teardown;
          registeredToken = metadata?.outerProjectToken ?? "";
        },
        confirmOuterProjectDeleted: async (context) => {
          confirmCalls += 1;
          expect(context.slotToken).toBe(registeredToken);
          if (shouldFailConfirm) {
            throw new Error("stop_unconfirmed: sidecar still running");
          }
        },
        runProcess: (invocation) => {
          envToken = invocation.env.MAGPIE_OUTER_SLOT_ID ?? "";
          markRunnerStarted();
          return new Promise((resolvePromise) => {
            invocation.signal?.addEventListener(
              "abort",
              () => {
                resolvePromise({
                  exitCode: null,
                  signal: "SIGTERM",
                  stdout: "",
                  stderr: "",
                });
              },
              { once: true },
            );
          });
        },
      });
      await runnerStarted;
      expect(registeredToken).toMatch(/^magpie-outer-[0-9a-f]{16}$/);
      expect(envToken).toBe(registeredToken);
      shouldFailConfirm = true;
      abortController.abort(new Error("SIGINT"));
      await expect(runPromise).rejects.toThrow();
      await expect(registeredTeardown!()).rejects.toThrow(/stop_unconfirmed/i);
      expect(confirmCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("latches teardown invoked during async onTeardownRegistered so Harbor runner never enters", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir } = await createFakeTaskDir(tempRoot, slot.task);
    try {
      const jobsAwaited = join(tempRoot, "jobs-awaited");
      await mkdir(jobsAwaited, { mode: 0o700 });
      const events: string[] = [];
      let runnerEntered = false;
      let confirmCalls = 0;

      await expect(
        runOuter({
          slot,
          taskDir,
          jobs: jobsAwaited,
          campaignId: RUN_ID,
          configId: CONFIG_ID,
          repoRoot: REPO_ROOT,
          executeSlot: async () => {
            return makeFakeOuterSlotResult();
          },
          confirmOuterProjectDeleted: async () => {
            confirmCalls += 1;
            events.push("confirm-deleted");
          },
          onTeardownRegistered: async (teardown) => {
            events.push("reg-start");
            await teardown();
            events.push("reg-after-teardown");
          },
          runProcess: async (invocation) => {
            runnerEntered = true;
            events.push(
              `runner-entered:aborted=${String(invocation.signal?.aborted)}`,
            );
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
      ).rejects.toThrow(/aborted before launch/i);

      expect(runnerEntered).toBe(false);
      expect(confirmCalls).toBe(1);
      expect(events).toEqual([
        "reg-start",
        "confirm-deleted",
        "reg-after-teardown",
      ]);

      const jobsPending = join(tempRoot, "jobs-pending");
      await mkdir(jobsPending, { mode: 0o700 });
      let releaseConfirm!: () => void;
      const confirmGate = new Promise<void>((resolvePromise) => {
        releaseConfirm = resolvePromise;
      });
      let runnerEnteredSecond = false;
      const pendingRun = runOuter({
        slot,
        taskDir,
        jobs: jobsPending,
        campaignId: RUN_ID,
        configId: CONFIG_ID,
        repoRoot: REPO_ROOT,
        executeSlot: async () => {
          return makeFakeOuterSlotResult();
        },
        confirmOuterProjectDeleted: async () => {
          await confirmGate;
        },
        onTeardownRegistered: async (teardown) => {
          void teardown();
        },
        runProcess: async () => {
          runnerEnteredSecond = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 15);
      });
      releaseConfirm();
      await expect(pendingRun).rejects.toThrow(/aborted before launch/i);
      expect(runnerEnteredSecond).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
