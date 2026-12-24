import { open, type FileHandle } from "node:fs/promises";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import type { GuardTestHarness } from "./bindGuardsTestHelpers.ts";

/** Run ID used by planning guard fixtures. */
export const PLANNING_TEST_RUN_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
/** Correlation token used by planning guard fixtures. */
export const PLANNING_TEST_CORRELATION = "0123456789abcdef0123456789abcdef";
/** One-pixel PNG fixture used to verify image reads. */
export const TINY_PNG_RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
/** Alternate PNG fixture used to verify image identity checks. */
export const TINY_PNG_BLUE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAASUVORK5CYII=",
  "base64",
);

/** Path, flags, and close count captured for a fixture handle. */
export type TrackedOpenRecord = {
  path: string;
  flags: number | string | undefined;
  closeCount: number;
};

/** Fake open function and its recorded handle activity. */
export type TrackedOpenSpy = {
  openReadFileFn: typeof open;
  records: TrackedOpenRecord[];
};

type TrackedReadHooks = {
  onFirstHandleRead?: () => Promise<void>;
  onSecondHandleRead?: () => Promise<void>;
};

function _wrapTrackedHandle(
  options: Readonly<{
    realHandle: FileHandle;
    record: TrackedOpenRecord;
    hooks: Readonly<TrackedReadHooks>;
  }>,
): FileHandle {
  const { realHandle, record, hooks } = options;
  const originalClose = realHandle.close.bind(realHandle);
  const originalRead = realHandle.read.bind(realHandle);
  let readCalls = 0;
  return new Proxy(realHandle, {
    get: (target, property, receiver) => {
      if (property === "close") {
        return async () => {
          record.closeCount += 1;
          return originalClose();
        };
      }
      if (property === "read") {
        return async (...args: unknown[]) => {
          readCalls += 1;
          const readResult = await (
            originalRead as (...callArgs: unknown[]) => Promise<unknown>
          )(...args);
          if (readCalls === 1 && hooks.onFirstHandleRead !== undefined) {
            await hooks.onFirstHandleRead();
          }
          if (readCalls === 2 && hooks.onSecondHandleRead !== undefined) {
            await hooks.onSecondHandleRead();
          }
          return readResult;
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Wraps real `open` to assert `O_NOFOLLOW`, track closes, and hook reads. */
export function createTrackedOpenSpy(
  options: Readonly<TrackedReadHooks> = {},
): TrackedOpenSpy {
  const records: TrackedOpenRecord[] = [];
  const openReadFileFn = async (
    pathArg: Parameters<typeof open>[0],
    flagsArg?: Parameters<typeof open>[1],
    modeArg?: Parameters<typeof open>[2],
  ): Promise<FileHandle> => {
    const record: TrackedOpenRecord = {
      path: String(pathArg),
      flags: flagsArg,
      closeCount: 0,
    };
    records.push(record);
    const realHandle = await open(pathArg, flagsArg, modeArg);
    return _wrapTrackedHandle({ realHandle, record, hooks: options });
  };
  return { openReadFileFn, records };
}

/** Casts a guard test context object to `ExtensionToolContext` for reads. */
export function asToolContext(
  context: Record<string, unknown>,
): ExtensionToolContext {
  // The fixture implements only the context used by the planning read tool.
  return context as unknown as ExtensionToolContext;
}

/** Admits a `read` tool call and executes the registered planning `read`. */
export async function admitAndExecutePlanningRead(
  options: Readonly<{
    harness: GuardTestHarness;
    toolCallId: string;
    input: { path: string; offset?: number; limit?: number };
    signal?: AbortSignal;
  }>,
): Promise<unknown> {
  const admission = await options.harness.ext.emit(
    "tool_call",
    {
      type: "tool_call",
      toolCallId: options.toolCallId,
      toolName: "read",
      input: options.input,
    },
    options.harness.ctxHandle.ctx,
  );
  expect(admission).toBeUndefined();
  const readTool = options.harness.ext.registeredTools.get("read");
  expect(readTool).toBeDefined();
  return readTool!.execute(
    options.toolCallId,
    options.input,
    options.signal,
    undefined,
    asToolContext(options.harness.ctxHandle.ctx),
  );
}

/** Runs an async callback serially over `items` in order. */
export async function runSerially<TItem>(
  options: Readonly<{
    items: readonly TItem[];
    step: (item: TItem, index: number) => Promise<void>;
  }>,
): Promise<void> {
  const { items, step } = options;
  for (const [index, item] of items.entries()) {
    await step(item, index);
  }
}
