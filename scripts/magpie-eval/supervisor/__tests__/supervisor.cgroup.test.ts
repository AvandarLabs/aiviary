import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildColimaCgroupCommand,
  execColimaCgroupCommand,
  getCgroupBackendFromDockerContext,
  getFullContainerIdFromContainerRef,
} from "../cgroup.ts";
import { buildWorkerExecArgv } from "../docker.ts";

const execFileAsync = promisify(execFile);

const STERILE_TEST_ENV = {
  PATH: "/opt/m2/bin:/usr/bin:/bin",
  TZ: "UTC",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TERM: "dumb",
  NO_COLOR: "1",
  HOME: "/nonexistent",
  MAGPIE_LEGACY_HOME: "/run/m2/home",
};

describe("Colima cgroup commands, sterile env -i wrapper, and boundary faults", () => {
  let tempRoot = "";

  beforeAll(async () => {
    tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-sup-cgroup-")),
    );
  });

  afterAll(async () => {
    if (tempRoot !== "") {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("builds validated Colima host-side cgroup v2 commands for verify, attach, freeze, kill, and unfreeze", () => {
    const fullId = "a".repeat(64);
    expect(getCgroupBackendFromDockerContext({ dockerContext: "colima" })).toBe(
      "colima-host",
    );
    expect(
      getCgroupBackendFromDockerContext({ dockerContext: "colima-custom" }),
    ).toBe("colima-host");
    expect(
      getCgroupBackendFromDockerContext({ dockerContext: "default" }),
    ).toBe("in-container");

    const verifyCmd = buildColimaCgroupCommand({
      op: "verify",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
    });
    expect(verifyCmd.argv).toEqual([
      "ssh",
      "--",
      "sudo",
      "sh",
      "-s",
      "--",
      fullId,
      "magpie-worker",
    ]);
    expect(verifyCmd.script).toContain("cgroup.freeze");
    expect(verifyCmd.script).toContain("cgroup.kill");

    const attachCmd = buildColimaCgroupCommand({
      op: "attach",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
      containerPid: "42",
      dockerContext: "colima-gpu",
    });
    expect(attachCmd.argv.slice(0, 4)).toEqual([
      "ssh",
      "--profile",
      "gpu",
      "--",
    ]);
    expect(attachCmd.argv.at(-1)).toBe("42");
    expect(attachCmd.script).toContain("NSpid:");
    expect(attachCmd.script).toContain("10001");

    const freezeCmd = buildColimaCgroupCommand({
      op: "freeze",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
    });
    expect(freezeCmd.script).toContain("frozen 1");
    const unfreezeCmd = buildColimaCgroupCommand({
      op: "unfreeze",
      fullContainerId: fullId,
      cgroupName: "magpie-worker",
    });
    expect(unfreezeCmd.script).toContain("cgroup.procs");

    expect(() => {
      buildColimaCgroupCommand({
        op: "verify",
        fullContainerId: "short-id",
        cgroupName: "magpie-worker",
      });
    }).toThrow(/container/i);
    expect(() => {
      buildColimaCgroupCommand({
        op: "attach",
        fullContainerId: fullId,
        cgroupName: "magpie-worker",
        containerPid: "42;rm -rf /",
      });
    }).toThrow(/PID/i);
  });

  it("constructs env -i wrapper argv and rejects invalid env entries or non-absolute executables", () => {
    const workerArgv = buildWorkerExecArgv({
      containerId: "container-env-clean",
      cwd: "/app",
      env: STERILE_TEST_ENV,
      gateFifoPath: "/tmp/magpie-gates/gate-clean",
      argv: [
        "/opt/m2/bin/node",
        "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
        "--mode",
        "json",
        "--print",
      ],
    });
    expect(workerArgv).not.toContain("-e");
    const containerIndex = workerArgv.indexOf("container-env-clean");
    expect(containerIndex).toBeGreaterThan(-1);
    const inContainerArgv = workerArgv.slice(containerIndex + 1);
    expect(inContainerArgv.slice(0, 4)).toEqual([
      "/usr/bin/env",
      "-i",
      "PATH=/usr/bin:/bin",
      "/bin/sh",
    ]);
    expect(inContainerArgv[4]).toBe("-c");
    expect(inContainerArgv[5]).toContain('exec /usr/bin/env -i "$@"');
    expect(inContainerArgv[7]).toBe("/tmp/magpie-gates/gate-clean");
    expect(inContainerArgv).toContain("MAGPIE_LEGACY_HOME=/run/m2/home");
    expect(inContainerArgv).toContain("HOME=/nonexistent");
    const nodeIndex = inContainerArgv.indexOf("/opt/m2/bin/node");
    expect(nodeIndex).toBeGreaterThan(
      inContainerArgv.indexOf("HOME=/nonexistent"),
    );
    expect(inContainerArgv.slice(nodeIndex)).toEqual([
      "/opt/m2/bin/node",
      "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
      "--mode",
      "json",
      "--print",
    ]);

    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { "-i": "bad" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["/opt/m2/bin/node"],
      });
    }).toThrow(/env/i);
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { TZ: "UTC\0bad" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["/opt/m2/bin/node"],
      });
    }).toThrow(/env/i);
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { TZ: "UTC" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["node", "script.ts"],
      });
    }).toThrow(/absolute/i);
    expect(() => {
      buildWorkerExecArgv({
        containerId: "container-env-clean",
        cwd: "/app",
        env: { TZ: "UTC" },
        gateFifoPath: "/tmp/magpie-gates/gate-clean",
        argv: ["/tmp/FOO=BAR"],
      });
    }).toThrow(/executable/i);
  });

  it("clears inherited container environment variables with env -i at runtime", async () => {
    const gateFile = join(tempRoot, "gate-env-probe.txt");
    await writeFile(gateFile, "go\n", { mode: 0o600 });
    const probeArgv = buildWorkerExecArgv({
      containerId: "container-env-clean",
      cwd: "/app",
      env: STERILE_TEST_ENV,
      gateFifoPath: gateFile,
      argv: [
        process.execPath,
        "-e",
        "process.stdout.write(JSON.stringify(process.env))",
      ],
    });
    const containerPos = probeArgv.indexOf("container-env-clean");
    const command = probeArgv[containerPos + 1]!;
    const commandArgs = probeArgv.slice(containerPos + 2);
    const { stdout } = await execFileAsync(command, commandArgs, {
      env: {
        PATH: "/usr/bin:/bin",
        PYTHON_VERSION: "3.11.18",
        PYTHON_SHA256:
          "9120e0a653868f6e3698d36cdd99e5a58903ec9469e448f21d98f7b16d8fa290",
        PYTHONPATH: "/app:",
        GPG_KEY: "A035C8C1",
        HOSTNAME: "leaked-host",
        MAGPIE_WORKER_UID_GID: "10001:10001",
      },
    });
    const observedEnv = JSON.parse(stdout) as Record<string, string>;
    if (process.platform === "darwin") {
      delete observedEnv["__CF_USER_TEXT_ENCODING"];
    }
    expect(observedEnv).toEqual(STERILE_TEST_ENV);
    expect(observedEnv["PYTHON_VERSION"]).toBeUndefined();
    expect(observedEnv["PYTHON_SHA256"]).toBeUndefined();
    expect(observedEnv["PYTHONPATH"]).toBeUndefined();
    expect(observedEnv["HOSTNAME"]).toBeUndefined();
    expect(observedEnv["PWD"]).toBeUndefined();
    expect(observedEnv["MAGPIE_WORKER_UID_GID"]).toBeUndefined();
  });

  it("maps Colima cgroup and docker inspect subprocess failures to typed faults without leaking stderr", async () => {
    const binDir = join(tempRoot, "i18-cgroup-bin");
    const sentinelColima = "SENTINEL_CGROUP_STDERR_SECRET_991";
    const sentinelDocker = "SENTINEL_DOCKER_INSPECT_SECRET_992";
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    const fakeColima = join(binDir, "colima");
    await writeFile(
      fakeColima,
      `#!/bin/sh\necho "${sentinelColima}" >&2\nexit 23\n`,
      { mode: 0o755 },
    );
    await chmod(fakeColima, 0o755);
    const fakeDocker = join(binDir, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\necho "${sentinelDocker}" >&2\nexit 19\n`,
      { mode: 0o755 },
    );
    await chmod(fakeDocker, 0o755);

    const previousPath = process.env["PATH"];
    process.env["PATH"] = `${binDir}:${previousPath ?? "/usr/bin:/bin"}`;
    try {
      const freezeCmd = buildColimaCgroupCommand({
        op: "freeze",
        fullContainerId: "f".repeat(64),
        cgroupName: "magpie-worker",
      });
      let colimaError: unknown;
      try {
        await execColimaCgroupCommand(freezeCmd);
      } catch (error: unknown) {
        colimaError = error;
      }
      expect(colimaError).toBeInstanceOf(Error);
      const colimaMessage =
        colimaError instanceof Error
          ? colimaError.message
          : String(colimaError);
      expect(colimaMessage).not.toContain(sentinelColima);
      expect(colimaMessage).toMatch(/stop_unconfirmed|process_error/i);
      expect(colimaMessage).toMatch(/cgroup:colima-freeze/i);
      expect(colimaMessage).toMatch(/retry/i);

      let dockerError: unknown;
      try {
        await getFullContainerIdFromContainerRef("short-ctr-id");
      } catch (error: unknown) {
        dockerError = error;
      }
      expect(dockerError).toBeInstanceOf(Error);
      const dockerMessage =
        dockerError instanceof Error
          ? dockerError.message
          : String(dockerError);
      expect(dockerMessage).not.toContain(sentinelDocker);
      expect(dockerMessage).toMatch(/process_error/i);
      expect(dockerMessage).toMatch(/cgroup:container-inspect/i);
      expect(dockerMessage).toMatch(/retry/i);
    } finally {
      if (previousPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = previousPath;
      }
    }
  });
});
