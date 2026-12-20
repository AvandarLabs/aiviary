import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import { loadFixture } from "../fixtures/fixtures.ts";
import { ARM_SCHEMA } from "../schedule/schedule.ts";
import { tokensEqual } from "../shared/primitives.ts";
import type { RunSlotResult } from "../supervisor/supervisor.ts";
import {
  CONTROL_REQUEST_SCHEMA,
  CONTROL_RESPONSE_SCHEMA,
  CONTROL_RUNS_ENV,
  CONTROL_SOCKET_ENV,
  CONTROL_TOKEN_ENV,
  MAX_CONTROL_MSG_BYTES,
  RUNNER_ENV_SCHEMA,
} from "./innerTypes.ts";
import type {
  ControlRequest,
  ControlResponse,
  ControlServerHandle,
  ControlServerOptions,
  ControlServerState,
  RunInnerRunnerOptions,
} from "./innerTypes.ts";
import { assertFreshRunDirInNamespace } from "./smevalsCli/smevalsCli.ts";

/** Sends one JSON control payload over a Unix socket and reads the reply. */
function _callParentControlSocket(
  socketPath: string,
  request: Readonly<ControlRequest>,
): Promise<ControlResponse> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    let responseBuffer = "";
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.end(`${JSON.stringify(request)}\n`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      responseBuffer += chunk.toString("utf8");
      if (Buffer.byteLength(responseBuffer, "utf8") > MAX_CONTROL_MSG_BYTES) {
        socket.destroy(new Error("Control reply exceeded size limit."));
      }
    });
    socket.once("end", () => {
      try {
        resolvePromise(
          CONTROL_RESPONSE_SCHEMA.parse(JSON.parse(responseBuffer)),
        );
      } catch (error: unknown) {
        reject(error);
      }
    });
  });
}

/** Maps a `RunSlotResult` to the runner's fixed status line and exit code. */
function _slotResultToRunnerReply(
  result: Readonly<RunSlotResult>,
): ControlResponse {
  if (
    result.execution.supervisorTimeout === true ||
    result.execution.nativeTimeout === true
  ) {
    return { accepted: true, status: "timed_out", exitCode: 124 };
  }
  if (
    result.execution.exitCode === 0 &&
    result.stopConfirmed &&
    result.execution.coverage === "complete"
  ) {
    return { accepted: true, status: "completed", exitCode: 0 };
  }
  const rawExit = result.execution.exitCode;
  const failedExit = rawExit !== null && rawExit !== 0 ? rawExit : 1;
  return {
    accepted: true,
    status: "failed",
    exitCode: failedExit,
  };
}

/** Validates one inbound runner control message against the bound slot. */
async function _validateControlRequest(
  rawText: string,
  token: string,
  options: Readonly<ControlServerOptions>,
): Promise<{ ok: false } | { ok: true; canonicalRunDir: string }> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { ok: false };
  }
  const parsed = CONTROL_REQUEST_SCHEMA.safeParse(parsedJson);
  if (
    !parsed.success ||
    !tokensEqual(parsed.data.token, token) ||
    parsed.data.arm !== options.slot.arm ||
    parsed.data.model !== options.slot.model ||
    parsed.data.task !== options.slot.task ||
    parsed.data.fixture !== options.slot.task ||
    parsed.data.prompt !== options.fixture.prompt
  ) {
    return { ok: false };
  }
  try {
    const canonicalRunDir = await assertFreshRunDirInNamespace(
      parsed.data.runDir,
      options.canonicalRuns,
    );
    return { ok: true, canonicalRunDir };
  } catch {
    return { ok: false };
  }
}

/** Handles one connection on the private single-slot parent control socket. */
async function _processControlConnection(
  rawText: string,
  token: string,
  state: ControlServerState,
  options: Readonly<ControlServerOptions>,
): Promise<ControlResponse> {
  if (state.dispatched) {
    return { accepted: false, status: "failed", exitCode: 2 };
  }
  const validated = await _validateControlRequest(rawText, token, options);
  if (!validated.ok || state.dispatched) {
    return { accepted: false, status: "failed", exitCode: 2 };
  }
  state.dispatched = true;
  state.runDir = validated.canonicalRunDir;
  try {
    const result = await options.executeSlot({
      runDir: validated.canonicalRunDir,
    });
    state.slotResult = result;
    return _slotResultToRunnerReply(result);
  } catch {
    return { accepted: true, status: "failed", exitCode: 1 };
  }
}

/** Attaches request buffering and async reply handling to one socket. */
function _attachControlConnection(
  connection: Socket,
  token: string,
  state: ControlServerState,
  options: Readonly<ControlServerOptions>,
): void {
  let rawPayload = "";
  connection.on("error", () => {});
  connection.on("data", (chunk: Buffer) => {
    rawPayload += chunk.toString("utf8");
    if (Buffer.byteLength(rawPayload, "utf8") > MAX_CONTROL_MSG_BYTES) {
      connection.destroy();
    }
  });
  connection.once("end", () => {
    void _processControlConnection(rawPayload, token, state, options)
      .then((reply) => {
        connection.end(`${JSON.stringify(reply)}\n`, "utf8");
      })
      .catch(() => {
        connection.end(
          `${JSON.stringify({ accepted: false, status: "failed", exitCode: 2 })}\n`,
          "utf8",
        );
      });
  });
}

/** Starts a private single-slot 0600 Unix control server in a 0700 dir. */
export async function startControlServer(
  options: Readonly<ControlServerOptions>,
): Promise<ControlServerHandle> {
  const socketDir = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-ctl-")),
  );
  await chmod(socketDir, 0o700);
  const socketPath = join(socketDir, "slot.sock");
  const token = randomBytes(24).toString("hex");
  const state: ControlServerState = { dispatched: false };
  const server: Server = createServer({ allowHalfOpen: true }, (connection) => {
    _attachControlConnection(connection, token, state, options);
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolvePromise();
    });
  });
  await chmod(socketPath, 0o600);
  return {
    socketPath,
    token,
    getState: () => {
      return state;
    },
    close: async () => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
      await rm(socketDir, { recursive: true, force: true });
    },
  };
}

/** Parses and validates all `SMEVALS_*` and control env vars for a runner. */
function _parseRunnerEnv(
  env: Readonly<Record<string, string | undefined>>,
): z.infer<typeof RUNNER_ENV_SCHEMA> | undefined {
  const parsed = RUNNER_ENV_SCHEMA.safeParse({
    SMEVALS_MODEL: env.SMEVALS_MODEL,
    SMEVALS_TASK: env.SMEVALS_TASK,
    SMEVALS_TASK_FIXTURE: env.SMEVALS_TASK_FIXTURE,
    SMEVALS_PROMPT: env.SMEVALS_PROMPT,
    SMEVALS_RUN_DIR: env.SMEVALS_RUN_DIR,
    MAGPIE_INNER_CONTROL_SOCKET: env[CONTROL_SOCKET_ENV],
    MAGPIE_INNER_CONTROL_TOKEN: env[CONTROL_TOKEN_ENV],
    MAGPIE_INNER_RUNS_DIR: env[CONTROL_RUNS_ENV],
  });
  if (
    !parsed.success ||
    parsed.data.SMEVALS_TASK !== parsed.data.SMEVALS_TASK_FIXTURE
  ) {
    return undefined;
  }
  return parsed.data;
}

/** Validates prompt and fresh runDir, then sends one control dispatch. */
async function _dispatchValidatedRunner(
  arm: Arm,
  data: Readonly<z.infer<typeof RUNNER_ENV_SCHEMA>>,
  repoRoot?: string,
): Promise<ControlResponse | undefined> {
  const fixture = await loadFixture(data.SMEVALS_TASK, repoRoot);
  if (data.SMEVALS_PROMPT !== fixture.prompt) {
    return undefined;
  }
  const canonicalRunDir = await assertFreshRunDirInNamespace(
    data.SMEVALS_RUN_DIR,
    data.MAGPIE_INNER_RUNS_DIR,
  );
  return _callParentControlSocket(data.MAGPIE_INNER_CONTROL_SOCKET, {
    token: data.MAGPIE_INNER_CONTROL_TOKEN,
    arm,
    model: data.SMEVALS_MODEL,
    task: data.SMEVALS_TASK,
    fixture: data.SMEVALS_TASK_FIXTURE,
    prompt: data.SMEVALS_PROMPT,
    runDir: canonicalRunDir,
  });
}

/**
 * Entry point for smevals runners `evals/magpie/inner/runners/*.mjs`.
 * Rejects all CLI arguments, validates every `SMEVALS_*` env variable against
 * the pinned fixture and fresh run namespace, delegates execution to the bound
 * parent control channel, and writes only a fixed single-line status to stdout.
 *
 * @param arm Declared arm (`"bare-pi"` or `"magpie-legacy"`).
 * @param options Optional argv/env/stdout overrides for tests.
 * @returns Exit status (`0` completed, `124` timed out, nonzero on failure).
 */
export async function runInnerRunner(
  arm: Arm,
  options: Readonly<RunInnerRunnerOptions> = {},
): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const writeStdout =
    options.writeStdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  if (argv.length > 0 || !ARM_SCHEMA.safeParse(arm).success) {
    return 2;
  }
  const data = _parseRunnerEnv(env);
  if (data === undefined) {
    return 2;
  }
  try {
    const reply = await _dispatchValidatedRunner(arm, data, options.repoRoot);
    if (reply === undefined || !reply.accepted) {
      return 2;
    }
    writeStdout(`${reply.status}\n`);
    return reply.exitCode;
  } catch {
    return 2;
  }
}
