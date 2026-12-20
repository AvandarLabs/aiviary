import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleOuterControlMessage } from "./controlOps.ts";
import type { OuterControlOptions, OuterControlState } from "./controlOps.ts";

export type { OuterControlOptions, OuterControlState };

const MAX_CONTROL_MSG_BYTES = 1024 * 1024;

/** Handle for managing a running outer control socket server. */
export type OuterControlHandle = {
  socketPath: string;
  token: string;
  getState: () => OuterControlState;
  abortAndStop: () => Promise<void>;
  close: () => Promise<void>;
};

/** Attaches half-open request/reply handling to one control connection. */
function _attachOuterControlConn(
  connection: Socket,
  token: string,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): void {
  let messageBuffer = "";
  connection.on("error", () => {});
  connection.on("data", (chunk: Buffer) => {
    messageBuffer += chunk.toString("utf8");
    if (Buffer.byteLength(messageBuffer, "utf8") > MAX_CONTROL_MSG_BYTES) {
      connection.destroy();
    }
  });
  connection.once("end", () => {
    void handleOuterControlMessage(messageBuffer, token, state, options)
      .then((reply) => {
        connection.end(`${JSON.stringify(reply)}\n`, "utf8");
      })
      .catch(() => {
        connection.end(
          `${JSON.stringify({ accepted: false, reason: "internal_error" })}\n`,
          "utf8",
        );
      });
  });
}

/** Links parent `AbortSignal` to outer slot cancellation and relay cut. */
function _bindOuterParentAbort(
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): () => void {
  const onParentAbort = (): void => {
    state.nativeCancelled = true;
    if (!state.slotAbortController.signal.aborted) {
      state.slotAbortController.abort(new Error("Outer campaign aborted."));
    }
    options.revokeRelay?.();
  };
  if (options.parentSignal?.aborted === true) {
    onParentAbort();
  } else {
    options.parentSignal?.addEventListener("abort", onParentAbort, {
      once: true,
    });
  }
  return onParentAbort;
}

/** Builds the `OuterControlHandle` managing abort/stop and socket cleanup. */
function _createOuterControlHandle(handleOptions: {
  socketPath: string;
  token: string;
  directory: string;
  server: Server;
  state: OuterControlState;
  options: Readonly<OuterControlOptions>;
  onParentAbort: () => void;
}): OuterControlHandle {
  const { state, options, server, directory, onParentAbort } = handleOptions;
  let closed = false;
  return {
    socketPath: handleOptions.socketPath,
    token: handleOptions.token,
    getState: () => {
      return state;
    },
    abortAndStop: async () => {
      onParentAbort();
      await state.inFlightRun?.catch(() => {});
      if (
        state.containerId !== undefined &&
        state.slotResult?.stopConfirmed !== true
      ) {
        await options.cancelSlot(state.containerId);
      }
    },
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      options.parentSignal?.removeEventListener("abort", onParentAbort);
      await new Promise<void>((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Starts the host-only single-slot 0600 Unix control socket server. */
export async function startOuterControlServer(
  options: Readonly<OuterControlOptions>,
): Promise<OuterControlHandle> {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-outer-ctl-")),
  );
  await chmod(directory, 0o700);
  const socketPath = join(directory, "outer.sock");
  const token = randomBytes(24).toString("hex");
  const state: OuterControlState = {
    setupDone: false,
    dispatched: false,
    nativeCancelled: false,
    slotAbortController: new AbortController(),
  };
  const onParentAbort = _bindOuterParentAbort(state, options);
  const server: Server = createServer({ allowHalfOpen: true }, (connection) => {
    _attachOuterControlConn(connection, token, state, options);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(socketPath, () => {
      resolvePromise();
    });
  });
  await chmod(socketPath, 0o600);
  return _createOuterControlHandle({
    socketPath,
    token,
    directory,
    server,
    state,
    options,
    onParentAbort,
  });
}
