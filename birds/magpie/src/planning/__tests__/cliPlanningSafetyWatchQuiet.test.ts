import { afterEach, expect, it, vi } from "vitest";
import { waitForWatchQuiet } from "./cliPlanningSafetyWatchQuietHelpers.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("restarts the quiet window for every late watcher event", async () => {
  vi.useFakeTimers();
  const listeners = new Set<() => void>();
  const settled = vi.fn();
  const quiet = waitForWatchQuiet({
    registerWake: (wake) => {
      listeners.add(wake);
      return () => {
        listeners.delete(wake);
      };
    },
    quietMs: 100,
    timeoutMs: 500,
  }).then(settled);
  await vi.advanceTimersByTimeAsync(90);
  listeners.forEach((wake) => {
    wake();
  });
  await vi.advanceTimersByTimeAsync(90);
  listeners.forEach((wake) => {
    wake();
  });
  await vi.advanceTimersByTimeAsync(99);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await quiet;
  expect(settled).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

it("fails within the deadline when events never stop", async () => {
  vi.useFakeTimers();
  const listeners = new Set<() => void>();
  const quiet = waitForWatchQuiet({
    registerWake: (wake) => {
      listeners.add(wake);
      return () => {
        listeners.delete(wake);
      };
    },
    quietMs: 100,
    timeoutMs: 250,
  });
  const result = expect(quiet).rejects.toThrow(
    "Timed out waiting for fs.watch to become quiet",
  );
  await vi.advanceTimersByTimeAsync(90);
  listeners.forEach((wake) => {
    wake();
  });
  await vi.advanceTimersByTimeAsync(90);
  listeners.forEach((wake) => {
    wake();
  });
  await vi.advanceTimersByTimeAsync(70);
  await result;
  expect(listeners.size).toBe(0);
});
