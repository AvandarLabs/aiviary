import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const FULL_CONTAINER_ID_RE = /^[0-9a-f]{64}$/;
const CGROUP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PID_RE = /^[1-9][0-9]*$/;
const COLIMA_PROFILE_RE = /^colima-([a-z0-9][a-z0-9_-]{0,63})$/;
const WORKER_UID = "10001" as const;

/** Host/container cgroup supervision backend selected for the active Docker context. */
export type CgroupBackend = "colima-host" | "in-container";

/** Operation supported by the Colima host-side cgroup v2 controller. */
export type ColimaCgroupOp =
  | "verify"
  | "attach"
  | "freeze"
  | "unfreeze"
  | "kill"
  | "read-procs";

/** Input options for building one Colima host-side cgroup v2 command. */
export type BuildColimaCgroupCommandOptions = {
  op: ColimaCgroupOp;
  fullContainerId: string;
  cgroupName: string;
  containerPid?: string;
  dockerContext?: string;
};

/** Validated Colima host-side cgroup command (`colima` argv + stdin script). */
export type ColimaCgroupCommand = {
  argv: string[];
  script: string;
};

const RESOLVE_BASE_SNIPPET = [
  "set -eu",
  'if [ -d "/sys/fs/cgroup/docker/$1" ]; then',
  '  BASE="/sys/fs/cgroup/docker/$1"',
  'elif [ -d "/sys/fs/cgroup/system.slice/docker-$1.scope" ]; then',
  '  BASE="/sys/fs/cgroup/system.slice/docker-$1.scope"',
  "else",
  '  echo "Container cgroup directory not found" >&2',
  "  exit 1",
  "fi",
  'CG="$BASE/$2"',
].join("\n");

const OP_SCRIPTS: Readonly<Record<ColimaCgroupOp, string>> = {
  verify: [
    RESOLVE_BASE_SNIPPET,
    'mkdir -p "$CG"',
    'test -w "$CG/cgroup.freeze" -a -r "$CG/cgroup.procs" -a -w "$CG/cgroup.kill"',
  ].join("\n"),
  attach: [
    RESOLVE_BASE_SNIPPET,
    'TARGET_PID="$3"',
    'FOUND=""',
    'for p in $(cat "$BASE/cgroup.procs"); do',
    `  if awk -v target="$TARGET_PID" '/^NSpid:/ { if ($NF == target) ok=1 } /^Uid:/ { if ($2 == ${WORKER_UID}) u=1 } END { exit !(ok && u) }' "/proc/$p/status" 2>/dev/null; then`,
    '    FOUND="$p"',
    "    break",
    "  fi",
    "done",
    '[ -n "$FOUND" ]',
    'printf "%s\\n" "$FOUND" > "$CG/cgroup.procs"',
  ].join("\n"),
  freeze: [
    RESOLVE_BASE_SNIPPET,
    'printf "1\\n" > "$CG/cgroup.freeze"',
    "i=0",
    'while [ "$i" -lt 50 ]; do',
    '  if grep -q "^frozen 1$" "$CG/cgroup.events" 2>/dev/null; then exit 0; fi',
    "  sleep 0.01",
    "  i=$((i + 1))",
    "done",
    'grep -q "^frozen 1$" "$CG/cgroup.events"',
  ].join("\n"),
  unfreeze: [
    RESOLVE_BASE_SNIPPET,
    'REMAINING="$(cat "$CG/cgroup.procs" 2>/dev/null | tr -d "[:space:]")"',
    '[ -z "$REMAINING" ]',
    'printf "0\\n" > "$CG/cgroup.freeze"',
  ].join("\n"),
  kill: [
    RESOLVE_BASE_SNIPPET,
    'printf "1\\n" > "$CG/cgroup.freeze"',
    'printf "1\\n" > "$CG/cgroup.kill"',
  ].join("\n"),
  "read-procs": [
    RESOLVE_BASE_SNIPPET,
    'cat "$CG/cgroup.procs" 2>/dev/null || true',
  ].join("\n"),
};

/** Validates a 64-char hex full Docker container ID. */
function _assertFullContainerId(fullContainerId: string): void {
  if (!FULL_CONTAINER_ID_RE.test(fullContainerId)) {
    throw new Error(`Invalid full container ID: ${fullContainerId}`);
  }
}

/** Validates a safe cgroup v2 leaf name. */
function _assertValidCgroupLeaf(cgroupName: string): void {
  if (!CGROUP_NAME_RE.test(cgroupName)) {
    throw new Error(`Invalid worker cgroup name: ${cgroupName}`);
  }
}

/**
 * Selects the cgroup v2 control backend from the active Docker context name.
 * Colima contexts supervise `/sys/fs/cgroup/docker/<id>/<leaf>` directly on
 * the Linux VM host so unprivileged containers keep `/sys/fs/cgroup` read-only.
 *
 * @param options Active Docker context name.
 * @returns `"colima-host"` for Colima contexts, else `"in-container"`.
 */
export function resolveCgroupBackend(
  options: Readonly<{ dockerContext?: string }>,
): CgroupBackend {
  const ctx = (options.dockerContext ?? "").trim();
  if (ctx === "colima" || COLIMA_PROFILE_RE.test(ctx)) {
    return "colima-host";
  }
  return "in-container";
}

/**
 * Builds a validated `colima ssh -- sudo sh -s -- ...` invocation and stdin
 * script for host-side cgroup v2 supervision without SSH shell quoting hazards.
 *
 * @param options Operation, 64-hex container ID, cgroup leaf, optional PID/context.
 * @returns Argv array for `colima` and POSIX script to feed on stdin.
 */
export function buildColimaCgroupCommand(
  options: Readonly<BuildColimaCgroupCommandOptions>,
): ColimaCgroupCommand {
  _assertFullContainerId(options.fullContainerId);
  _assertValidCgroupLeaf(options.cgroupName);
  const positionalArgs = [options.fullContainerId, options.cgroupName];
  if (options.op === "attach") {
    if (
      options.containerPid === undefined ||
      !PID_RE.test(options.containerPid)
    ) {
      throw new Error(`Invalid container worker PID: ${options.containerPid}`);
    }
    positionalArgs.push(options.containerPid);
  }
  const profileMatch = COLIMA_PROFILE_RE.exec(
    (options.dockerContext ?? "").trim(),
  );
  const profileArgs =
    profileMatch !== null && profileMatch[1] !== undefined
      ? ["--profile", profileMatch[1]]
      : [];
  return {
    argv: [
      "ssh",
      ...profileArgs,
      "--",
      "sudo",
      "sh",
      "-s",
      "--",
      ...positionalArgs,
    ],
    script: `${OP_SCRIPTS[options.op]}\n`,
  };
}

/** Runs one validated Colima host-side cgroup v2 command via stdin piping. */
export function execColimaCgroupCommand(
  command: Readonly<ColimaCgroupCommand>,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("colima", [...command.argv], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolvePromise(stdout);
      } else {
        reject(
          new Error(
            `Colima cgroup command exited ${String(code)}: ${stderr.trim()}`,
          ),
        );
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(command.script, "utf8");
  });
}

/** Queries the active Docker context name without forwarding credentials. */
export async function detectActiveDockerContext(): Promise<string> {
  try {
    const { stdout } = await execFileAsync("docker", ["context", "show"], {
      timeout: 5_000,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

/** Resolves a container ID or short hostname to its full 64-char hex ID. */
export async function resolveFullContainerId(
  containerId: string,
): Promise<string> {
  if (FULL_CONTAINER_ID_RE.test(containerId)) {
    return containerId;
  }
  const { stdout } = await execFileAsync(
    "docker",
    ["inspect", "--format", "{{.Id}}", containerId],
    { timeout: 5_000 },
  );
  const fullId = stdout.trim();
  _assertFullContainerId(fullId);
  return fullId;
}
