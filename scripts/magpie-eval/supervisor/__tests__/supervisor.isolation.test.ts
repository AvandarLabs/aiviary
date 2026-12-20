import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertContainerIsolation,
  buildAttachErrorFifoCleanupArgv,
  buildAttachErrorWorkerKillArgv,
  buildCgroupFallbackWorkerKillArgv,
  buildDockerControlArgv,
  buildGateFifoCreateArgs,
  buildWorkerExecArgv,
  loadRuntimeCompose,
  parseWorkerPidFromStderr,
  SUPERVISOR_UID_GID,
  WORKER_UID_GID,
} from "../docker.ts";
import type { ContainerInspection } from "../docker.ts";
import {
  REPO_ROOT,
  validContainerInspection,
} from "./supervisorTestHelpers.ts";

/** Builds a valid Harbor main container inspection using Colima mounts. */
function _buildColimaHarborInspection(): ContainerInspection {
  const base = validContainerInspection();
  return {
    ...base,
    user: "",
    capDrop: [],
    capAdd: [],
    mounts: [
      {
        source: "/Users/example/.cache/avandar-magpie-docker-tmp/ws",
        destination: "/opt/m2/workspace",
        readOnly: true,
      },
      {
        source: "/Users/example/.local/state/aiviary/m2/inputs/runtime/bin",
        destination: "/opt/m2/bin",
        readOnly: true,
      },
      {
        source: "/Users/example/.cache/avandar-magpie-docker-tmp/jobs/agent",
        destination: "/logs/agent",
        readOnly: false,
      },
      {
        source: "/Users/example/.cache/avandar-magpie-docker-tmp/jobs/verifier",
        destination: "/logs/verifier",
        readOnly: false,
      },
      {
        source:
          "/Users/example/.cache/avandar-magpie-docker-tmp/jobs/artifacts",
        destination: "/logs/artifacts",
        readOnly: false,
      },
    ],
  };
}

describe("container isolation, compose.yaml, and control argv validation", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(await mkdtemp(join(tmpdir(), "magpie-sup-iso-")));
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("loads compose.yaml with UID separation and rejects symlink traversal", async () => {
    const compose = await loadRuntimeCompose(REPO_ROOT);
    expect(compose.services.task.network_mode).toBe("none");
    expect(compose.services.supervisor.user).toBe(SUPERVISOR_UID_GID);
    expect(compose.services.task.user).toBe(SUPERVISOR_UID_GID);
    expect(SUPERVISOR_UID_GID).not.toBe(WORKER_UID_GID);
    expect(compose.services.task.cap_drop).toContain("ALL");
    expect(compose.services.task.security_opt).toContain(
      "no-new-privileges:true",
    );
    const homeTmpfs = compose.services.task.tmpfs.find((entry) => {
      return entry.startsWith("/run/m2/home:");
    });
    expect(homeTmpfs).toContain("uid=10001");
    expect(homeTmpfs).toContain("gid=10001");

    const badRepoRoot = await mkdtemp(join(tempRoot, "symlink-compose-"));
    await mkdir(join(badRepoRoot, "evals", "magpie"), { recursive: true });
    await symlink(
      join(REPO_ROOT, "evals", "magpie", "runtime"),
      join(badRepoRoot, "evals", "magpie", "runtime"),
    );
    await expect(loadRuntimeCompose(badRepoRoot)).rejects.toThrow(/symlink/i);
  });

  it("builds validated root control, FIFO, kill, and worker exec argvs", () => {
    const controlArgv = buildDockerControlArgv("container-1", [
      "cat",
      "/sys/fs/cgroup/magpie-worker/cgroup.procs",
    ]);
    expect(controlArgv.slice(0, 4)).toEqual(["exec", "-u", "0", "container-1"]);

    const fifoArgs = buildGateFifoCreateArgs("/tmp/magpie-gates/gate-abc");
    expect(fifoArgs.join(" ")).not.toContain("chown");
    expect(fifoArgs.join(" ")).toContain("0644");
    expect(fifoArgs.join(" ")).toContain("0755");

    expect(parseWorkerPidFromStderr("__MAGPIE_WORKER_PID__12")).toBeUndefined();
    expect(parseWorkerPidFromStderr("__MAGPIE_WORKER_PID__12345\n")).toBe(
      "12345",
    );

    const killArgv = buildAttachErrorWorkerKillArgv("container-1", "12345");
    expect(killArgv.slice(0, 4)).toEqual([
      "exec",
      "-u",
      WORKER_UID_GID,
      "container-1",
    ]);
    expect(killArgv.join(" ")).toContain('kill -9 "$1"');
    expect(killArgv).toContain("12345");
    expect(killArgv.join(" ")).not.toContain("rm -f");
    expect(() => {
      buildAttachErrorWorkerKillArgv("container-1", "123;bad");
    }).toThrow(/Invalid container worker PID/);

    const unlinkArgv = buildAttachErrorFifoCleanupArgv(
      "container-1",
      "/tmp/magpie-gates/gate-abc",
    );
    expect(unlinkArgv.slice(0, 4)).toEqual(["exec", "-u", "0", "container-1"]);
    expect(unlinkArgv.join(" ")).toContain('rm -f "$1"');
    expect(unlinkArgv).toContain("/tmp/magpie-gates/gate-abc");
    expect(unlinkArgv.join(" ")).not.toContain("kill");
  });

  it("builds fallback cgroup kill and unprivileged worker exec argvs", () => {
    const fallbackKillArgv = buildCgroupFallbackWorkerKillArgv("container-1", [
      "101",
      "202",
    ]);
    expect(fallbackKillArgv.slice(0, 4)).toEqual([
      "exec",
      "-u",
      WORKER_UID_GID,
      "container-1",
    ]);
    expect(fallbackKillArgv.join(" ")).toContain('kill -9 "$p"');
    expect(fallbackKillArgv).toContain("101");
    expect(fallbackKillArgv).toContain("202");
    expect(() => {
      buildCgroupFallbackWorkerKillArgv("container-1", []);
    }).toThrow();
    expect(() => {
      buildCgroupFallbackWorkerKillArgv("container-1", ["101;bad"]);
    }).toThrow();

    const workerArgv = buildWorkerExecArgv({
      containerId: "container-1",
      cwd: "/app",
      env: { TZ: "UTC" },
      gateFifoPath: "/tmp/magpie-gates/gate-abc",
      argv: [
        "/opt/m2/bin/node",
        "/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts",
      ],
    });
    expect(workerArgv.slice(0, 4)).toEqual([
      "exec",
      "-i",
      "-u",
      WORKER_UID_GID,
    ]);
    expect(workerArgv.join(" ")).not.toContain("cgroup.procs");
  });

  it("rejects unsafe container configurations across inner and harbor-main profiles", () => {
    const valid = validContainerInspection();
    expect(() => {
      assertContainerIsolation(valid);
    }).not.toThrow();
    const invalidConfigs: ContainerInspection[] = [
      { ...valid, user: WORKER_UID_GID },
      { ...valid, user: "10002:10001" },
      { ...valid, networkMode: "bridge" },
      { ...valid, user: "root" },
      { ...valid, privileged: true },
      {
        ...valid,
        mounts: [
          ...valid.mounts,
          {
            source: "/var/run/docker.sock",
            destination: "/var/run/docker.sock",
            readOnly: false,
          },
        ],
      },
      {
        ...valid,
        mounts: valid.mounts.map((mount) => {
          return mount.destination === "/opt/m2/workspace"
            ? { ...mount, readOnly: false }
            : mount;
        }),
      },
    ];
    invalidConfigs.forEach((config) => {
      expect(() => {
        assertContainerIsolation(config);
      }).toThrow();
    });

    const validHarborMain: ContainerInspection = {
      ...valid,
      user: "",
      capDrop: [],
      capAdd: [],
      mounts: valid.mounts.filter((mount) => {
        return mount.destination !== "/run/m2/relay";
      }),
    };
    expect(() => {
      assertContainerIsolation(validHarborMain, undefined, {
        profile: "harbor-main",
      });
    }).not.toThrow();
    expect(() => {
      assertContainerIsolation(
        { ...validHarborMain, capAdd: ["SYS_ADMIN"] },
        undefined,
        { profile: "harbor-main" },
      );
    }).toThrow(/capabilities/i);
  });

  it("allows Colima staged runtime and Harbor log mounts while rejecting home roots and dotfiles", () => {
    const base = validContainerInspection();
    const colimaHarbor = _buildColimaHarborInspection();
    expect(() => {
      assertContainerIsolation(colimaHarbor, undefined, {
        profile: "harbor-main",
      });
    }).not.toThrow();

    const badSources = [
      "/Users/example",
      "/Users/example/",
      "/home/example",
      "/Users/example/.ssh",
      "/Users/example/.magpie/sessions",
      "/Users/example/.pi/agent",
      "/Users/example/src/repo/.git",
      "/Users/example/tasks/solution",
    ];
    badSources.forEach((source) => {
      expect(() => {
        assertContainerIsolation(
          {
            ...colimaHarbor,
            mounts: [
              { ...colimaHarbor.mounts[0]!, source },
              ...colimaHarbor.mounts.slice(1),
            ],
          },
          undefined,
          { profile: "harbor-main" },
        );
      }, `expected rejection for source ${source}`).toThrow();
    });

    expect(() => {
      assertContainerIsolation(
        {
          ...colimaHarbor,
          mounts: [
            ...colimaHarbor.mounts,
            {
              source: "/Users/example/.cache/avandar-magpie-docker-tmp/extra",
              destination: "/tests",
              readOnly: true,
            },
          ],
        },
        undefined,
        { profile: "harbor-main" },
      );
    }).toThrow();
    expect(() => {
      assertContainerIsolation({
        ...base,
        mounts: [
          ...base.mounts,
          {
            source: "/var/lib/m2/logs",
            destination: "/logs/agent",
            readOnly: false,
          },
        ],
      });
    }).toThrow();
  });
});
