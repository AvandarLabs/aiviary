import type {
  AuxiliaryPassthroughOptions,
  AuxiliaryStreamRuntime,
} from "./chatTransportInternal.types.ts";
import {
  cancelAuxiliaryReservation,
  completeAuxiliaryReservation,
  dropAuxiliaryReservation,
} from "./chatTransportResponseHelpers.ts";
import { isTransportActive, toAbortError } from "./chatTransportUrlHelpers.ts";
import { createSseDoneTracker, feedSseChunk } from "./sseDoneTrackerHelpers.ts";

/** Aborts an active auxiliary stream and releases its session reservation. */
function _abortAuxiliaryStream(runtime: AuxiliaryStreamRuntime): void {
  if (runtime.isSettled) {
    return;
  }
  runtime.isSettled = true;
  runtime.detachAbort();
  if (!runtime.hasCompleted) {
    cancelAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
    });
  }
  const reason = runtime.callerSignal?.aborted
    ? runtime.callerSignal.reason
    : runtime.combinedSignal.reason;
  try {
    runtime.controller?.error(toAbortError(reason));
  } catch {
    // Ignore if controller is already closed or errored.
  }
  void runtime.reader.cancel(runtime.combinedSignal.reason).catch(() => {});
}

/** Rejects an auxiliary stream when its transport is no longer active. */
function _failInactiveAuxiliaryStream(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): void {
  const { runtime, controller } = options;
  runtime.isSettled = true;
  runtime.detachAbort();
  dropAuxiliaryReservation(runtime.reservation);
  void runtime.reader.cancel("transport-inactive").catch(() => {});
  controller.error(
    new Error(
      "Magpie chat transport is no longer active for the current session.",
    ),
  );
}

/** Runs shared post-chat `session.complete()` for auxiliary SSE and EOF. */
async function _runAuxiliaryCompletion(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
    cancelReaderOnFailure: boolean;
  }>,
): Promise<boolean> {
  const { runtime, controller, cancelReaderOnFailure } = options;
  runtime.detachAbort();
  if (!isTransportActive(runtime.state)) {
    _failInactiveAuxiliaryStream({ runtime, controller });
    return false;
  }
  try {
    const outcome = await completeAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
      callerSignal: runtime.callerSignal,
    });
    if (runtime.isSettled) {
      return false;
    }
    if (!outcome.ok) {
      runtime.isSettled = true;
      if (cancelReaderOnFailure) {
        void runtime.reader.cancel(outcome.failure.message).catch(() => {});
      }
      controller.error(new Error(outcome.failure.message));
      return false;
    }
    runtime.hasCompleted = true;
    return true;
  } catch (error: unknown) {
    if (runtime.isSettled) {
      return false;
    }
    runtime.isSettled = true;
    if (cancelReaderOnFailure) {
      void runtime.reader.cancel(error).catch(() => {});
    }
    controller.error(error);
    return false;
  }
}

/** Runs `session.complete()` before enqueuing an SSE `[DONE]` chunk. */
async function _completeBeforeSseDone(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
    chunkValue: Uint8Array;
  }>,
): Promise<void> {
  const { runtime, controller, chunkValue } = options;
  const completed = await _runAuxiliaryCompletion({
    runtime,
    controller,
    cancelReaderOnFailure: true,
  });
  if (!completed) {
    return;
  }
  if (runtime.combinedSignal.aborted) {
    _abortAuxiliaryStream(runtime);
    return;
  }
  runtime.attachAbort();
  controller.enqueue(chunkValue);
}

/** Runs EOF completion on an auxiliary 2xx stream with cancel guards. */
async function _onAuxiliaryEof(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): Promise<void> {
  const { runtime, controller } = options;
  if (runtime.hasCompleted) {
    runtime.detachAbort();
    runtime.isSettled = true;
    controller.close();
    return;
  }
  const completed = await _runAuxiliaryCompletion({
    runtime,
    controller,
    cancelReaderOnFailure: false,
  });
  if (!completed) {
    return;
  }
  runtime.isSettled = true;
  controller.close();
}

/** Settles one read error during `_pullAuxiliaryChunk` without double error. */
function _onAuxiliaryPullError(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
    error: unknown;
  }>,
): void {
  const { runtime, controller, error } = options;
  if (runtime.isSettled) {
    return;
  }
  runtime.isSettled = true;
  runtime.detachAbort();
  if (!runtime.hasCompleted) {
    cancelAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
    });
  }
  controller.error(error);
}

/** Pulls one auxiliary pass-through chunk and handles `[DONE]` or EOF. */
async function _pullAuxiliaryChunk(
  options: Readonly<{
    runtime: AuxiliaryStreamRuntime;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }>,
): Promise<void> {
  const { runtime, controller } = options;
  if (runtime.isSettled) {
    return;
  }
  if (runtime.combinedSignal.aborted) {
    _abortAuxiliaryStream(runtime);
    return;
  }
  try {
    const chunk = await runtime.reader.read();
    if (runtime.isSettled) {
      return;
    }
    if (runtime.combinedSignal.aborted) {
      _abortAuxiliaryStream(runtime);
      return;
    }
    if (chunk.done) {
      await _onAuxiliaryEof({ runtime, controller });
      return;
    }
    const sawSseDone =
      !runtime.hasCompleted &&
      runtime.sseTracker !== undefined &&
      feedSseChunk({ tracker: runtime.sseTracker, chunk: chunk.value });
    if (sawSseDone) {
      await _completeBeforeSseDone({
        runtime,
        controller,
        chunkValue: chunk.value,
      });
      return;
    }
    controller.enqueue(chunk.value);
  } catch (error: unknown) {
    _onAuxiliaryPullError({ runtime, controller, error });
  }
}

/** Cancels an auxiliary stream cleanly on early consumer cancellation. */
async function _cancelAuxiliaryStream(
  options: Readonly<{ runtime: AuxiliaryStreamRuntime; reason: unknown }>,
): Promise<void> {
  const { runtime, reason } = options;
  runtime.isSettled = true;
  runtime.detachAbort();
  if (!runtime.hasCompleted) {
    cancelAuxiliaryReservation({
      state: runtime.state,
      reservation: runtime.reservation,
    });
  }
  try {
    await runtime.reader.cancel(reason);
  } catch {
    // Ignore secondary reader cancel errors.
  }
}

/** Initializes runtime state for an auxiliary pass-through stream. */
function _createAuxiliaryRuntime(
  options: Readonly<AuxiliaryPassthroughOptions>,
): AuxiliaryStreamRuntime {
  const runtime: AuxiliaryStreamRuntime = {
    state: options.state,
    reader: options.reader,
    reservation: options.reservation,
    callerSignal: options.callerSignal,
    combinedSignal: options.combinedSignal,
    sseTracker: options.isStreamed ? createSseDoneTracker() : undefined,
    hasCompleted: false,
    isSettled: false,
    controller: undefined,
    attachAbort: () => {},
    detachAbort: () => {},
  };
  const onAbort = () => {
    _abortAuxiliaryStream(runtime);
  };
  runtime.attachAbort = () => {
    if (!runtime.combinedSignal.aborted) {
      runtime.combinedSignal.addEventListener("abort", onAbort, { once: true });
    }
  };
  runtime.detachAbort = () => {
    runtime.combinedSignal.removeEventListener("abort", onAbort);
  };
  runtime.attachAbort();
  return runtime;
}

/** Creates a single-pass ReadableStream that cleans up an auxiliary stream. */
export function createAuxiliaryPassthroughStream(
  options: Readonly<AuxiliaryPassthroughOptions>,
): ReadableStream<Uint8Array> {
  const runtime = _createAuxiliaryRuntime(options);
  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        runtime.controller = controller;
        if (runtime.combinedSignal.aborted) {
          _abortAuxiliaryStream(runtime);
        }
      },
      pull: (controller) => {
        return _pullAuxiliaryChunk({ runtime, controller });
      },
      cancel: (reason) => {
        return _cancelAuxiliaryStream({ runtime, reason });
      },
    },
    { highWaterMark: 0 },
  );
}
