import type {
  AcquiredBodyBytes,
  CapturedAdmissionHeader,
  CapturedBodySource,
  TransportState,
} from "./chatTransportInternal.types.ts";
import {
  abortForCanceledPreparedRun,
  checkActiveOrBlocked,
} from "./chatTransportResponseHelpers.ts";
import { toAbortError } from "./chatTransportUrlHelpers.ts";

/** Races an async body read against `signal` so disposal settles at once. */
function _racePromiseWithSignal<TValue>(
  options: Readonly<{
    promise: Promise<TValue>;
    signal: AbortSignal;
    onAbort?: () => void;
  }>,
): Promise<TValue> {
  const { promise, signal, onAbort } = options;
  if (signal.aborted) {
    onAbort?.();
    void promise.catch(() => {});
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<TValue>((resolve, reject) => {
    const onAbortEvent = (): void => {
      onAbort?.();
      reject(toAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbortEvent, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbortEvent);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbortEvent);
        reject(error);
      },
    );
  });
}

/** Concatenates copied `Uint8Array` chunks into a single private buffer. */
function _concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const totalLength = chunks.reduce((sum, chunk) => {
    return sum + chunk.byteLength;
  }, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  chunks.forEach((chunk) => {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return combined;
}

/** Reads a cloned Request `ReadableStream` while observing `signal`. */
async function _readStreamBytesWithSignal(
  options: Readonly<{
    stream: ReadableStream<Uint8Array>;
    signal: AbortSignal;
  }>,
): Promise<Uint8Array> {
  const reader = options.stream.getReader();
  const chunks: Uint8Array[] = [];
  const cancelReader = (): void => {
    void reader.cancel(options.signal.reason).catch(() => {});
  };
  const readLoop = async (): Promise<Uint8Array> => {
    const chunk = await _racePromiseWithSignal({
      promise: reader.read(),
      signal: options.signal,
      onAbort: cancelReader,
    });
    if (chunk.done) {
      return _concatBytes(chunks);
    }
    chunks.push(chunk.value.slice());
    return await readLoop();
  };
  return await readLoop();
}

/** Materializes private body bytes from `bodySource` with cancellation. */
async function _readBodySourceBytes(
  options: Readonly<{
    bodySource: CapturedBodySource;
    signal: AbortSignal;
  }>,
): Promise<Uint8Array | undefined> {
  const { bodySource, signal } = options;
  if (bodySource.kind === "bytes") {
    return bodySource.bytes;
  }
  if (bodySource.kind === "blob") {
    const buffer = await _racePromiseWithSignal({
      promise: bodySource.blob.arrayBuffer(),
      signal,
    });
    return new Uint8Array(buffer);
  }
  if (bodySource.kind === "cloned-request") {
    const { cloned } = bodySource;
    if (cloned.body === null) {
      return undefined;
    }
    if (cloned.body !== undefined) {
      return await _readStreamBytesWithSignal({ stream: cloned.body, signal });
    }
    const buffer = await _racePromiseWithSignal({
      promise: cloned.arrayBuffer(),
      signal,
    });
    return new Uint8Array(buffer);
  }
  return undefined;
}

/** Builds an `AbortSignal` combining caller, run, session, and disposal. */
function _createAcquisitionSignal(
  options: Readonly<{
    state: Readonly<TransportState>;
    callerSignal: AbortSignal | undefined;
    preparedRunSignal: AbortSignal | undefined;
  }>,
): AbortSignal {
  const signals = [
    options.state.options.session.signal,
    options.state.disposeController.signal,
    options.callerSignal,
    options.preparedRunSignal,
  ].filter((signal): signal is AbortSignal => {
    return signal !== undefined;
  });
  return AbortSignal.any(signals);
}

/** Reads admission body bytes while honoring caller, run, and disposal. */
export async function readAdmissionBody(
  options: Readonly<{
    state: Readonly<TransportState>;
    admission: Readonly<CapturedAdmissionHeader>;
    preparedRunSignal: AbortSignal | undefined;
  }>,
): Promise<AcquiredBodyBytes> {
  const { state, admission, preparedRunSignal } = options;
  const acquisitionSignal = _createAcquisitionSignal({
    state,
    callerSignal: admission.callerSignal,
    preparedRunSignal,
  });
  try {
    const bytes = await _readBodySourceBytes({
      bodySource: admission.bodySource,
      signal: acquisitionSignal,
    });
    return { kind: "bytes", bytes };
  } catch (error: unknown) {
    const blocked = checkActiveOrBlocked({
      state,
      callerSignal: admission.callerSignal,
    });
    if (blocked !== undefined) {
      return { kind: "blocked", response: blocked };
    }
    if (preparedRunSignal?.aborted) {
      return {
        kind: "blocked",
        response: abortForCanceledPreparedRun({
          callerSignal: admission.callerSignal,
          preparedRunSignal,
        }),
      };
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    return { kind: "bytes", bytes: undefined };
  }
}
