/** Waits for an event-driven predicate without fixed sleep polling. */
export function waitForProbeEvent(
  options: Readonly<{
    isSatisfied: () => boolean;
    registerWake: (wake: () => void) => () => void;
    timeoutMs: number;
    signal?: AbortSignal;
  }>,
): Promise<void> {
  if (options.isSatisfied()) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      unregister();
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      rejectPromise(new Error("fs.watch probe wait cancelled."));
    };
    const unregister = options.registerWake(() => {
      if (options.isSatisfied()) {
        cleanup();
        resolvePromise();
      }
    });
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(
        new Error(
          `Timed out waiting ${options.timeoutMs}ms for fs.watch probe event.`,
        ),
      );
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer.unref?.();
  });
}

/** Waits for a quiet window, restarting it on every watcher event. */
export function waitForWatchQuiet(
  options: Readonly<{
    registerWake: (wake: () => void) => () => void;
    quietMs: number;
    timeoutMs: number;
  }>,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const finish = (error?: Error): void => {
      clearTimeout(quietTimer);
      clearTimeout(deadlineTimer);
      unregister();
      if (error) {
        rejectPromise(error);
      } else {
        resolvePromise();
      }
    };
    const restartQuietTimer = (): void => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        finish();
      }, options.quietMs);
    };
    let quietTimer = setTimeout(() => {
      finish();
    }, options.quietMs);
    const deadlineTimer = setTimeout(() => {
      finish(new Error("Timed out waiting for fs.watch to become quiet."));
    }, options.timeoutMs);
    const unregister = options.registerWake(restartQuietTimer);
  });
}
