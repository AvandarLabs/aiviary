import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../../session/buildStatus.ts";
import {
  DEFAULT_AVAILABLE_MEMORY_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAGPIE_MAIN_PATH,
  RECORD_SCHEMA,
} from "./cliFixture.constants.ts";
import type {
  RpcDriverEvent,
  RpcDriverState,
  RpcExitResult,
  RpcSessionDriver,
  RpcWaiter,
  StartRpcOptions,
} from "./cliFixture.types.ts";
import { buildPreloadHref } from "./cliFixturePreloadHelpers.ts";
import { armProcessTimeout } from "./cliFixtureProcessHelpers.ts";
import { parseJsonBody } from "./cliFixtureSseHelpers.ts";

type WaitFromListOptions<TValue> = {
  items: readonly TValue[];
  waiters: Array<RpcWaiter<TValue>>;
  predicate: (value: TValue) => boolean;
  fromIndex: number;
  timeoutMs: number;
  label: string;
  getStderr: () => string;
};

let rpcSpawnCounter = 0;

/** Builds the preload import URL for one managed RPC child process. */
async function _buildRpcPreloadHref(
  options: Readonly<StartRpcOptions>,
): Promise<string> {
  const { fixture } = options;
  rpcSpawnCounter += 1;
  const preloadHref = pathToFileURL(join(fixture.root, "cli-preload.mjs")).href;
  const logPath = join(fixture.root, `rpc-spawns-${rpcSpawnCounter}.jsonl`);
  await writeFile(logPath, "", "utf8");
  return buildPreloadHref({
    logPath,
    role: "wrapper",
    preloadHref,
    ollamaPort: fixture.ollamaPort,
    sinkPort: fixture.sinkPort,
    availableMemoryMode: "bytes",
    availableMemoryBytes: DEFAULT_AVAILABLE_MEMORY_BYTES,
    failMagpieReloadMarkerPath: options.failMagpieReloadMarkerPath,
    finalVerifyBarrier:
      options.finalVerifyBarrier !== undefined
        ? {
            birdHome: fixture.birdHome,
            projectPath: fixture.project,
            ...options.finalVerifyBarrier,
          }
        : undefined,
  });
}

/** Spawns Magpie in `--mode rpc` inside its own POSIX process group. */
async function _spawnRpcChild(
  options: Readonly<StartRpcOptions>,
): Promise<{ child: ChildProcess; isDetached: boolean }> {
  const { fixture } = options;
  const importHref = await _buildRpcPreloadHref(options);
  const isDetached = process.platform !== "win32";
  const child = spawn(
    process.execPath,
    [
      "--import",
      importHref,
      MAGPIE_MAIN_PATH,
      "--mode",
      "rpc",
      ...(options.extraArgs ?? []),
    ],
    {
      cwd: fixture.project,
      detached: isDetached,
      env: {
        PATH: process.env["PATH"],
        HOME: fixture.home,
        USERPROFILE: fixture.home,
        MAGPIE_HOME: fixture.birdHome,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin?.on("error", () => {});
  return { child, isDetached };
}

/** Resolves matching RPC waiters and returns the remaining list. */
function _notifyRpcWaiters<TValue>(
  options: Readonly<{ waiters: Array<RpcWaiter<TValue>>; value: TValue }>,
): Array<RpcWaiter<TValue>> {
  const remaining: Array<RpcWaiter<TValue>> = [];
  options.waiters.forEach((waiter) => {
    if (waiter.predicate(options.value)) {
      waiter.resolve(options.value);
    } else {
      remaining.push(waiter);
    }
  });
  return remaining;
}

function _recordRpcResponseAndStatus(
  options: Readonly<{ state: RpcDriverState; parsed: RpcDriverEvent }>,
): void {
  const { state, parsed } = options;
  if (parsed["type"] === "response" && typeof parsed["id"] === "string") {
    const waiter = state.responseWaiters.get(parsed["id"]);
    if (waiter !== undefined) {
      state.responseWaiters.delete(parsed["id"]);
      waiter(parsed);
    } else {
      state.responses.set(parsed["id"], parsed);
    }
  }
  if (
    parsed["type"] === "extension_ui_request" &&
    parsed["method"] === "setStatus" &&
    parsed["statusKey"] === MAGPIE_RUNTIME_STATUS_KEY
  ) {
    const text =
      typeof parsed["statusText"] === "string"
        ? parsed["statusText"]
        : undefined;
    state.statusHistory.push(text);
    state.statusWaiters = _notifyRpcWaiters({
      waiters: state.statusWaiters,
      value: text,
    });
  }
}

/** Dispatches one parsed RPC JSONL line to response, event, and status. */
function _onRpcStdoutLine(
  options: Readonly<{ state: RpcDriverState; rawLine: string }>,
): void {
  const { state, rawLine } = options;
  const line = rawLine.trim();
  if (line === "") {
    return;
  }
  state.stdoutLines.push(line);
  const parsedJson = parseJsonBody(line);
  if (!parsedJson.ok) {
    return;
  }
  const parsedRecord = RECORD_SCHEMA.safeParse(parsedJson.value);
  if (!parsedRecord.success) {
    return;
  }
  const parsed: RpcDriverEvent = parsedRecord.data;
  state.events.push(parsed);
  state.eventWaiters = _notifyRpcWaiters({
    waiters: state.eventWaiters,
    value: parsed,
  });
  _recordRpcResponseAndStatus({ state, parsed });
}

/** Waits for an existing or future matching RPC event/status with timeout. */
function _waitFromRpcList<TValue>(
  options: Readonly<WaitFromListOptions<TValue>>,
): Promise<TValue> {
  const existing = options.items.slice(options.fromIndex);
  let hasMatch = false;
  let matchedValue!: TValue;
  existing.some((item) => {
    if (options.predicate(item)) {
      hasMatch = true;
      matchedValue = item;
      return true;
    }
    return false;
  });
  if (hasMatch) {
    return Promise.resolve(matchedValue);
  }
  return new Promise((resolveValue, rejectValue) => {
    const entry: RpcWaiter<TValue> = {
      predicate: options.predicate,
      resolve: (value) => {
        clearTimeout(timer);
        resolveValue(value);
      },
    };
    const timer = setTimeout(() => {
      const idx = options.waiters.indexOf(entry);
      if (idx !== -1) {
        options.waiters.splice(idx, 1);
      }
      rejectValue(
        new Error(
          `Timed out waiting for ${options.label}. stderr=${options.getStderr()}`,
        ),
      );
    }, options.timeoutMs);
    timer.unref?.();
    options.waiters.push(entry);
  });
}

/** Sends one JSON-RPC command line and awaits its correlated response. */
function _sendRpcCommand(
  options: Readonly<{
    state: RpcDriverState;
    command: Readonly<Record<string, unknown>>;
  }>,
): Promise<RpcDriverEvent> {
  const { state, command } = options;
  const id = String(command["id"]);
  const existing = state.responses.get(id);
  if (existing !== undefined) {
    state.responses.delete(id);
    return Promise.resolve(existing);
  }
  return new Promise((resolveCmd, rejectCmd) => {
    const timer = setTimeout(() => {
      state.responseWaiters.delete(id);
      rejectCmd(
        new Error(
          `Timed out waiting for RPC response ${id}. stderr=${state.stderr}`,
        ),
      );
    }, DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    state.responseWaiters.set(id, (response) => {
      clearTimeout(timer);
      resolveCmd(response);
    });
    state.child.stdin?.write(`${JSON.stringify(command)}\n`);
  });
}

/** Creates initial mutable tracking state for a spawned RPC driver. */
function _createRpcDriverState(
  options: Readonly<{ child: ChildProcess; isDetached: boolean }>,
): RpcDriverState {
  let resolveExit!: (result: RpcExitResult) => void;
  const exitPromise = new Promise<RpcExitResult>((resolveFn) => {
    resolveExit = resolveFn;
  });
  const state: RpcDriverState = {
    child: options.child,
    isDetached: options.isDetached,
    stdoutLines: [],
    events: [],
    statusHistory: [],
    responses: new Map(),
    responseWaiters: new Map(),
    eventWaiters: [],
    statusWaiters: [],
    stderrWaiters: [],
    stderr: "",
    exited: false,
    exitCode: undefined,
    exitPromise,
  };
  options.child.once("close", (code) => {
    const normalizedCode = code ?? undefined;
    state.exited = true;
    state.exitCode = normalizedCode;
    resolveExit({ code: normalizedCode, stderr: state.stderr });
  });
  return state;
}

/** Attaches stdout JSONL framing and stderr capture listeners to the child. */
function _attachRpcListeners(state: RpcDriverState): void {
  state.child.stderr?.on("data", (chunk: Buffer) => {
    state.stderr += chunk.toString("utf8");
    state.stderrWaiters = _notifyRpcWaiters({
      waiters: state.stderrWaiters,
      value: state.stderr,
    });
  });
  let stdoutBuffer = "";
  state.child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    lines.forEach((rawLine) => {
      _onRpcStdoutLine({ state, rawLine });
    });
  });
}

/** Closes stdin and terminates the POSIX process group if shutdown stalls. */
async function _closeRpcDriver(
  state: Readonly<RpcDriverState>,
): Promise<RpcExitResult> {
  state.child.stdin?.end();
  const clearTimers = armProcessTimeout({
    child: state.child,
    isDetached: state.isDetached,
    timeoutMs: 8_000,
    onTimeout: () => {},
  });
  try {
    return await state.exitPromise;
  } finally {
    clearTimers();
  }
}

/**
 * Creates `waitForEvent`, `waitForStatus`, and `waitForStderr` bound to
 * `state`. Stdout and stderr are separate pipes with no read order between
 * them, so an RPC event never proves that earlier stderr has been read.
 */
function _createRpcWaitMethods(
  state: RpcDriverState,
): Pick<RpcSessionDriver, "waitForEvent" | "waitForStatus" | "waitForStderr"> {
  const getStderr = (): string => {
    return state.stderr;
  };
  return {
    waitForEvent: ({ predicate, fromIndex = 0, timeoutMs = 20_000 }) => {
      return _waitFromRpcList({
        items: state.events,
        waiters: state.eventWaiters,
        predicate,
        fromIndex,
        timeoutMs,
        label: "RPC event",
        getStderr,
      });
    },
    waitForStatus: ({ predicate, fromIndex = 0, timeoutMs = 20_000 }) => {
      return _waitFromRpcList({
        items: state.statusHistory,
        waiters: state.statusWaiters,
        predicate,
        fromIndex,
        timeoutMs,
        label: "magpie-runtime status",
        getStderr,
      });
    },
    waitForStderr: ({ text, count = 1, timeoutMs = 20_000 }) => {
      return _waitFromRpcList({
        items: [state.stderr],
        waiters: state.stderrWaiters,
        predicate: (stderr) => {
          return stderr.split(text).length - 1 >= count;
        },
        fromIndex: 0,
        timeoutMs,
        label: `stderr text ${JSON.stringify(text)} (count ${count})`,
        getStderr,
      });
    },
  };
}

/** Builds the public `RpcSessionDriver` facade over `state`. */
function _buildRpcDriverFacade(state: RpcDriverState): RpcSessionDriver {
  return {
    sendCommand: (command) => {
      return _sendRpcCommand({ state, command });
    },
    respondToConfirm: (id, confirmed) => {
      const response = {
        type: "extension_ui_response",
        id,
        confirmed,
      };
      state.child.stdin?.write(`${JSON.stringify(response)}\n`);
    },
    ..._createRpcWaitMethods(state),
    getEvents: () => {
      return [...state.events];
    },
    getStatusHistory: () => {
      return [...state.statusHistory];
    },
    getAllStdoutLines: () => {
      return [...state.stdoutLines];
    },
    getStderr: () => {
      return state.stderr;
    },
    isAlive: () => {
      return !state.exited && state.exitCode === undefined;
    },
    close: () => {
      return _closeRpcDriver(state);
    },
  };
}

/**
 * Starts a real Magpie `--mode rpc` child against `fixture` with POSIX
 * process-group timeout teardown and shared JSONL event/status readers.
 */
export async function startRpcDriver(
  options: Readonly<StartRpcOptions>,
): Promise<RpcSessionDriver> {
  const spawned = await _spawnRpcChild(options);
  const state = _createRpcDriverState(spawned);
  _attachRpcListeners(state);
  return _buildRpcDriverFacade(state);
}
