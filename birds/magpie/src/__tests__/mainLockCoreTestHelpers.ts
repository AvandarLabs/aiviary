import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import { MAGPIE_MODEL } from "../model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { MAGPIE_RUNTIME_OWNER_SYMBOL } from "../runtime/bindSession/bindSession.ts";

export function createPrescribedModel(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    provider: MAGPIE_MODEL.provider,
    id: MAGPIE_MODEL.id,
    api: MAGPIE_MODEL.api,
    baseUrl: MAGPIE_MODEL.baseUrl,
    contextWindow: MAGPIE_MODEL.contextWindow,
    maxTokens: MAGPIE_MODEL.maxTokens,
    input: [MAGPIE_MODEL.input],
    compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
    ...overrides,
  };
}

export type MockHandler = (event: unknown, ctx: unknown) => unknown;

async function _dispatchMockEvent(options: {
  event: string;
  registered: readonly MockHandler[];
  payload: unknown;
  ctx: unknown;
}): Promise<unknown> {
  let lastResult: unknown;
  for (const currentHandler of options.registered) {
    const outcome = await currentHandler(options.payload, options.ctx);
    if (outcome === undefined) {
      continue;
    }
    lastResult = outcome;
    if (
      options.event === "tool_call" &&
      typeof outcome === "object" &&
      outcome !== null &&
      "block" in outcome &&
      outcome.block === true
    ) {
      return outcome;
    }
  }
  return lastResult;
}

export function createMockEventRegistry(): {
  handlers: Map<string, MockHandler>;
  getHandlerCount: (event: string) => number;
  on: (event: string, handler: MockHandler) => () => void;
} {
  const handlerLists = new Map<string, MockHandler[]>();
  const handlers = new Map<string, MockHandler>();
  const syncEvent = (event: string): void => {
    const list = handlerLists.get(event) ?? [];
    if (list.length === 0) {
      handlers.delete(event);
      return;
    }
    handlers.set(event, (payload, ctx) => {
      return _dispatchMockEvent({
        event,
        registered: list.slice(),
        payload,
        ctx,
      });
    });
  };
  const on = (event: string, handler: MockHandler): (() => void) => {
    const list = handlerLists.get(event) ?? [];
    list.push(handler);
    handlerLists.set(event, list);
    syncEvent(event);
    return () => {
      const current = handlerLists.get(event);
      const index = current?.indexOf(handler) ?? -1;
      if (current !== undefined && index !== -1) {
        current.splice(index, 1);
        syncEvent(event);
      }
    };
  };
  const getHandlerCount = (event: string): number => {
    return handlerLists.get(event)?.length ?? 0;
  };
  return { handlers, getHandlerCount, on };
}

export function createMockPi(setModel: (model: unknown) => Promise<boolean>): {
  pi: ExtensionAPI;
  handlers: Map<string, MockHandler>;
} {
  const { handlers, on } = createMockEventRegistry();
  // Third-party ExtensionAPI has dozens of methods unused by these hooks.
  const pi = {
    on,
    setModel,
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => {
      return undefined;
    }),
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

export function resetGlobalOwner(): void {
  Reflect.deleteProperty(globalThis, MAGPIE_RUNTIME_OWNER_SYMBOL);
}

export function installWireRequestRecorder(): Array<{ url: string }> {
  const wireRequests: Array<{ url: string }> = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    wireRequests.push({ url: new URL(String(input)).pathname });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return wireRequests;
}

/** Verifies a latched session blocks direct chat completions with HTTP 403. */
export async function assertLatchedChatBlocked(
  wireRequests: ReadonlyArray<Readonly<{ url: string }>>,
): Promise<void> {
  const blocked = await globalThis.fetch(
    "http://127.0.0.1:11434/v1/chat/completions",
    {
      method: "POST",
      body: JSON.stringify({
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "hi" }],
      }),
    },
  );
  expect(blocked.status).toBe(403);
  expect(blocked.headers.get("x-should-retry")).toBe("false");
  expect(
    wireRequests.filter(({ url }) => {
      return url === "/v1/chat/completions";
    }),
  ).toHaveLength(0);
}
