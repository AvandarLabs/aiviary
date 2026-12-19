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

/** Typed fault codes emitted by sanitized host subprocess boundaries. */
export type BoundaryFaultCode = "process_error" | "stop_unconfirmed";

/** Structured safe diagnostic payload attached to boundary fault errors. */
export type BoundaryFaultDetails = {
  faultCode: BoundaryFaultCode;
  resourceId: string;
  retryHint: string;
  exitCode?: number | null;
  signal?: string | null;
};

/** Typed error emitted at subprocess boundaries without raw child stderr. */
export type SafeBoundaryFaultError = Error & {
  readonly boundaryFault: Readonly<BoundaryFaultDetails>;
};

/**
 * Creates a sanitized subprocess boundary error carrying a typed fault code,
 * logical resource ID, and safe retry instruction (never raw stderr or paths).
 *
 * @param details Typed fault code, logical resource ID, retry hint, exit info.
 * @returns `SafeBoundaryFaultError` instance with readonly `boundaryFault`.
 */
export function createBoundaryFaultError(
  details: Readonly<BoundaryFaultDetails>,
): SafeBoundaryFaultError {
  const statusPart =
    typeof details.exitCode === "number"
      ? ` (exit ${details.exitCode})`
      : typeof details.signal === "string" && details.signal !== ""
        ? ` (signal ${details.signal})`
        : "";
  const error = new Error(
    `Subprocess fault [${details.faultCode}] on ${details.resourceId}${statusPart}. ${details.retryHint}`,
  ) as SafeBoundaryFaultError;
  Object.defineProperty(error, "boundaryFault", {
    value: Object.freeze({ ...details }),
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return error;
}

/**
 * Type guard identifying errors created by `createBoundaryFaultError`.
 *
 * @param error Unknown thrown value.
 * @returns `true` when `error` is a `SafeBoundaryFaultError`.
 */
export function isBoundaryFaultError(
  error: unknown,
): error is SafeBoundaryFaultError {
  if (!(error instanceof Error) || !("boundaryFault" in error)) {
    return false;
  }
  const fault = (error as { boundaryFault?: unknown }).boundaryFault;
  if (typeof fault !== "object" || fault === null) {
    return false;
  }
  const candidate = fault as Partial<BoundaryFaultDetails>;
  return (
    (candidate.faultCode === "process_error" ||
      candidate.faultCode === "stop_unconfirmed") &&
    typeof candidate.resourceId === "string" &&
    typeof candidate.retryHint === "string"
  );
}

/** Validated Colima host-side cgroup command (`colima` argv + stdin script). */
export type ColimaCgroupCommand = {
  op?: ColimaCgroupOp;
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
    op: options.op,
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

/** Resolves the typed fault code for one Colima cgroup control operation. */
function _resolveColimaFaultCode(op?: ColimaCgroupOp): BoundaryFaultCode {
  if (op === "freeze" || op === "kill" || op === "unfreeze") {
    return "stop_unconfirmed";
  }
  return "process_error";
}

/** Runs one validated Colima host-side cgroup v2 command via stdin piping. */
export function execColimaCgroupCommand(
  command: Readonly<ColimaCgroupCommand>,
): Promise<string> {
  const resourceId = `cgroup:colima-${command.op ?? "command"}`;
  const faultCode = _resolveColimaFaultCode(command.op);
  const retryHint = "Verify Colima VM cgroup v2 access and retry.";
  return new Promise((resolvePromise, reject) => {
    const child = spawn("colima", [...command.argv], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    // Drain stderr without buffering or interpolating raw native text.
    child.stderr.resume();
    child.once("error", () => {
      reject(createBoundaryFaultError({ faultCode, resourceId, retryHint }));
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolvePromise(stdout);
        return;
      }
      reject(
        createBoundaryFaultError({
          faultCode,
          resourceId,
          retryHint,
          exitCode: code,
          signal,
        }),
      );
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
  let stdout: string;
  try {
    const result = await execFileAsync(
      "docker",
      ["inspect", "--format", "{{.Id}}", containerId],
      { timeout: 5_000 },
    );
    stdout = result.stdout;
  } catch (error: unknown) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "number"
        ? (error as { code: number }).code
        : undefined;
    throw createBoundaryFaultError({
      faultCode: "process_error",
      resourceId: "cgroup:container-inspect",
      retryHint: "Verify Docker daemon and container availability, then retry.",
      exitCode: code,
    });
  }
  const fullId = stdout.trim();
  _assertFullContainerId(fullId);
  return fullId;
}
