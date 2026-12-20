import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { sha256Hex } from "../baseline/baseline.ts";
import { parseVerifierTestCounts } from "../outer/outer.ts";
import {
  buildDockerControlArgv,
  buildWorkerAppProvisionArgs,
  buildWorkerAppWritePreflightArgv,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
import type {
  VerifierControlOutcome,
  VerifierControlRequest,
} from "./stageTypes.ts";

const execFileAsync = promisify(execFile);

type PrepareOuterControlContainerOptions = {
  containerName: string;
  repoRoot: string;
  inputsDir: string;
  request: Readonly<VerifierControlRequest>;
};

const OUTER_CONTROL_SOLVE_ENV = [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "TZ=UTC",
  "LANG=C.UTF-8",
  "LC_ALL=C.UTF-8",
  "TERM=dumb",
  "NO_COLOR=1",
  "HOME=/run/m2/home",
  "TMPDIR=/run/m2/home",
] as const;

/** Builds positive-control solution copy, UID-10001 solve, and cleanup cmds. */
function _buildPositiveControlCommands(
  containerName: string,
  taskDir: string,
): ReadonlyArray<readonly [string, string[]]> {
  return [
    ["docker", ["exec", "-u", "0", containerName, "mkdir", "-p", "/solution"]],
    [
      "docker",
      ["cp", `${join(taskDir, "solution")}/.`, `${containerName}:/solution/`],
    ],
    [
      "docker",
      ["exec", "-u", "0", containerName, "chmod", "-R", "a+rX", "/solution"],
    ],
    [
      "docker",
      [
        "exec",
        "-u",
        WORKER_UID_GID,
        "-w",
        "/app",
        containerName,
        "/usr/bin/env",
        "-i",
        ...OUTER_CONTROL_SOLVE_ENV,
        "bash",
        "/solution/solve.sh",
      ],
    ],
    ["docker", ["exec", "-u", "0", containerName, "rm", "-rf", "/solution"]],
  ];
}

/** Builds Harbor container launch, `/app` provision, and preflight cmds. */
function _buildControlContainerBootstrapCommands(
  options: Readonly<PrepareOuterControlContainerOptions>,
): ReadonlyArray<readonly [string, string[]]> {
  const { containerName, request } = options;
  return [
    [
      "docker",
      [
        "run",
        "-d",
        "--name",
        containerName,
        "--network",
        "none",
        "--workdir",
        "/app",
        "--security-opt",
        "no-new-privileges:true",
        "--tmpfs",
        "/run/m2/home:rw,nosuid,nodev,mode=0700,uid=10001,gid=10001",
        request.imageId,
        "sleep",
        "300",
      ],
    ],
    [
      "docker",
      buildDockerControlArgv(containerName, buildWorkerAppProvisionArgs()),
    ],
    [
      "docker",
      buildWorkerAppWritePreflightArgv(containerName, ".magpie-preflight-l1"),
    ],
  ];
}

/** Builds post-solution verifier replay and `/tests` staging commands. */
function _buildControlVerifierStageCommands(
  options: Readonly<PrepareOuterControlContainerOptions>,
): ReadonlyArray<readonly [string, string[]]> {
  const { containerName, request } = options;
  const replayPy = join(
    options.repoRoot,
    "evals",
    "magpie",
    "outer",
    "replay.py",
  );
  return [
    [
      "python3",
      [
        "-B",
        replayPy,
        "install-container",
        "--stop-confirmed",
        "--container-id",
        containerName,
        "--bundle",
        join(options.inputsDir, "verifier"),
      ],
    ],
    [
      "docker",
      [
        "exec",
        "-u",
        "0",
        containerName,
        "mkdir",
        "-p",
        "/tests",
        "/logs/verifier",
      ],
    ],
    [
      "docker",
      ["cp", `${join(request.taskDir, "tests")}/.`, `${containerName}:/tests/`],
    ],
  ];
}

/**
 * Builds the ordered setup commands for one offline outer control container:
 * starts the container in the effective Harbor environment, provisions `/app`
 * for `10001:10001`, runs disposable write-and-remove preflight as `10001`,
 * runs positive `/solution/solve.sh` under UID `10001:10001` with sterile
 * `env -i` before removing `/solution`, and only then stages verifier replay
 * and `/tests`.
 *
 * @param options Container name, repo root, inputs root, and control request.
 * @returns Ordered list of `[command, argv]` tuples.
 */
export function buildOuterControlPrepCommands(
  options: Readonly<PrepareOuterControlContainerOptions>,
): ReadonlyArray<readonly [string, string[]]> {
  const bootstrap = _buildControlContainerBootstrapCommands(options);
  const verifierStage = _buildControlVerifierStageCommands(options);
  return options.request.mode === "positive"
    ? [
        ...bootstrap,
        ..._buildPositiveControlCommands(
          options.containerName,
          options.request.taskDir,
        ),
        ...verifierStage,
      ]
    : [...bootstrap, ...verifierStage];
}

/**
 * Builds offline `docker exec` arguments for running unchanged `/tests/test.sh`
 * with strict `UV_OFFLINE`, `UV_NO_INDEX`, `UV_NO_CONFIG`, and
 * `UV_PYTHON_DOWNLOADS`.
 *
 * @param containerName Prepared offline control container ID or name.
 * @returns Argument vector passed to `docker`.
 */
export function buildOuterControlVerifierExecArgs(
  containerName: string,
): string[] {
  return [
    "exec",
    "-e",
    "UV_OFFLINE=1",
    "-e",
    "UV_NO_INDEX=1",
    "-e",
    "UV_NO_CONFIG=1",
    "-e",
    "UV_PYTHON_DOWNLOADS=never",
    "-e",
    "UV_FIND_LINKS=/run/m2/verifier-replay/wheels",
    "-e",
    "UV_CACHE_DIR=/run/m2/verifier-replay/uv-cache",
    "-e",
    "UV_PYTHON_INSTALL_DIR=/run/m2/verifier-replay/python",
    containerName,
    "bash",
    "/tests/test.sh",
  ];
}

/** Starts an offline control container, installs replay, copies tests. */
async function _prepareOuterControlContainer(
  options: Readonly<PrepareOuterControlContainerOptions>,
): Promise<void> {
  const commands = buildOuterControlPrepCommands(options);
  for (const [command, argv] of commands) {
    await execFileAsync(command, argv);
  }
}

/** Runs unchanged `/tests/test.sh` offline inside the control container. */
async function _execOuterControlVerifier(
  containerName: string,
): Promise<{ stdout: string; reward: number | null }> {
  const { stdout } = await execFileAsync(
    "docker",
    buildOuterControlVerifierExecArgs(containerName),
  ).catch((error: unknown) => {
    const rawStdout =
      typeof error === "object" && error !== null && "stdout" in error
        ? (error as { stdout?: unknown }).stdout
        : "";
    return { stdout: String(rawStdout ?? "") };
  });
  const rewardRaw = await execFileAsync("docker", [
    "exec",
    containerName,
    "cat",
    "/logs/verifier/reward.txt",
  ]).catch(() => {
    return { stdout: "" };
  });
  const parsedReward = Number(rewardRaw.stdout.trim());
  const reward =
    rewardRaw.stdout.trim() !== "" && Number.isFinite(parsedReward)
      ? parsedReward
      : null;
  return { stdout, reward };
}

/** Runs one offline outer positive/negative Docker control with `replay.py`. */
export async function runDefaultOuterControl(options: {
  repoRoot: string;
  inputsDir: string;
  request: Readonly<VerifierControlRequest>;
}): Promise<VerifierControlOutcome> {
  const { request } = options;
  const testShPath = join(request.taskDir, "tests", "test.sh");
  const testShBeforeSha256 = sha256Hex(await readFile(testShPath));
  const containerName = `magpie-l1-${request.taskId}-${request.mode}-${randomBytes(4).toString("hex")}`;
  try {
    await _prepareOuterControlContainer({ ...options, containerName });
    const { stdout, reward } = await _execOuterControlVerifier(containerName);
    const counts = parseVerifierTestCounts({ stdoutText: stdout });
    return {
      bootstrapOk: true,
      collected: counts?.collected ?? 0,
      passed: counts?.passed ?? 0,
      failed: counts?.failed ?? 0,
      reward,
      testShBeforeSha256,
      testShAfterSha256: sha256Hex(await readFile(testShPath)),
    };
  } catch {
    return {
      bootstrapOk: false,
      collected: 0,
      passed: 0,
      failed: 0,
      reward: null,
      testShBeforeSha256,
      testShAfterSha256: sha256Hex(await readFile(testShPath)),
    };
  } finally {
    await execFileAsync("docker", ["rm", "-f", containerName]).catch(() => {});
  }
}
