import { afterEach, describe, expect, it } from "vitest";
import type { vi } from "vitest";
import { MAGPIE_MODEL } from "../../../model/prescription/prescription.ts";
import { CHAT_COMPLETIONS_URL } from "../../chatTransport/chatTransport.ts";
import type { SessionOwner } from "../../session/session.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "../bindSession.ts";
import type { FakeExtensionHarness } from "./bindSessionFixture.types.ts";
import {
  cleanupBindSessionTest,
  createStartedBindHarness,
} from "./bindSessionHarnessHelpers.ts";
import {
  expectTerminalBlockResponse,
  finishResponseAndMessageEnd,
  postChatPayload,
  postSimpleChat,
  prepareTaggedPrimary,
  sendAuxChat,
  sendTaggedSummary,
} from "./bindSessionTurnHelpers.ts";

afterEach(cleanupBindSessionTest);

async function _prepareTwoPendingHeaders(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    preparedPayload: Readonly<Record<string, unknown>>;
  }>,
): Promise<{
  primaryHeaders: Record<string, string>;
  summaryHeaders: Record<string, string>;
}> {
  const primaryHeaders: Record<string, string> = {};
  const summaryHeaders: Record<string, string> = {};
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers: primaryHeaders },
    options.ctx,
  );
  await options.ext.emit(
    "before_provider_headers",
    { type: "before_provider_headers", headers: summaryHeaders },
    options.ctx,
  );
  await options.ext.emit(
    "before_provider_request",
    { type: "before_provider_request", payload: options.preparedPayload },
    options.ctx,
  );
  return { primaryHeaders, summaryHeaders };
}

async function _expectBlockedAmbiguousPair(
  options: Readonly<{
    order: "primary-first" | "summary-first";
    primaryHeaders: Readonly<Record<string, string>>;
    summaryHeaders: Readonly<Record<string, string>>;
    primaryPayload: Readonly<Record<string, unknown>>;
    summaryPayload: Readonly<Record<string, unknown>>;
  }>,
): Promise<void> {
  const first =
    options.order === "primary-first"
      ? { payload: options.primaryPayload, headers: options.primaryHeaders }
      : { payload: options.summaryPayload, headers: options.summaryHeaders };
  const second =
    options.order === "primary-first"
      ? { payload: options.summaryPayload, headers: options.summaryHeaders }
      : { payload: options.primaryPayload, headers: options.primaryHeaders };
  const sendPayload = (
    entry: Readonly<{
      payload: Readonly<Record<string, unknown>>;
      headers: Readonly<Record<string, string>>;
    }>,
  ): Promise<Response> => {
    return globalThis.fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...entry.headers },
      body: JSON.stringify(entry.payload),
    });
  };
  await expectTerminalBlockResponse(sendPayload(first), /ambiguous/i);
  await expectTerminalBlockResponse(sendPayload(second), /ambiguous/i);
}

function _expectAmbiguousBlockedResult(
  options: Readonly<{
    blocked: unknown;
    owner: Readonly<SessionOwner>;
    reportError: ReturnType<typeof vi.fn>;
  }>,
): string {
  expect(options.blocked).toMatchObject({
    message: {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    },
  });
  expect(options.owner.getFailure()?.code).toBe("chat-correlation-ambiguous");
  expect(options.reportError).toHaveBeenCalledTimes(1);
  const entry = options.reportError.mock.calls[0]?.[0] as
    | { message?: string }
    | undefined;
  return entry?.message ?? "";
}

async function _finishLivePrimaryAfterPrePrepAux(
  options: Readonly<{
    ext: Readonly<FakeExtensionHarness>;
    ctx: Record<string, unknown>;
    primaryHeaders: Readonly<Record<string, string>>;
    outgoingContent: string;
  }>,
): Promise<unknown> {
  await sendAuxChat("filtered unrelated aux fetch");
  await sendTaggedSummary({
    ext: options.ext,
    ctx: options.ctx,
    content: "second tagged aux call",
  });
  await options.ext.emit(
    "before_provider_request",
    {
      type: "before_provider_request",
      payload: {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "live primary" }],
      },
    },
    options.ctx,
  );
  await postChatPayload({
    payload: {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: options.outgoingContent }],
    },
    headers: options.primaryHeaders,
  });
  return await finishResponseAndMessageEnd({
    ext: options.ext,
    ctx: options.ctx,
    promptTokens: 100,
  });
}

describe("bindSession ambiguous pending headers and auxiliary lifetime", () => {
  it.each(["primary-first", "summary-first"] as const)(
    "fails closed instead of crediting a summary estimate when two pending headers precede an edited primary (%s)",
    async (order) => {
      const { owner, ext, ctxHandle, requests, reportError } =
        await createStartedBindHarness({ mode: "json" });
      const { primaryHeaders, summaryHeaders } =
        await _prepareTwoPendingHeaders({
          ext,
          ctx: ctxHandle.ctx,
          preparedPayload: {
            model: MAGPIE_MODEL.id,
            messages: [{ role: "user", content: "short primary" }],
          },
        });
      await _expectBlockedAmbiguousPair({
        order,
        primaryHeaders,
        summaryHeaders,
        primaryPayload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "edited primary" }],
        },
        summaryPayload: {
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "s".repeat(12_800) }],
        },
      });
      expect(requests).toHaveLength(0);
      const blocked = await finishResponseAndMessageEnd({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
      });
      const message = _expectAmbiguousBlockedResult({
        blocked,
        owner,
        reportError,
      });
      expect(message).toMatch(/ambiguous/i);
      expect(message).not.toContain("3211");
    },
  );

  it.each(["summary-first", "primary-first"] as const)(
    "fails closed when two pending headers carry identical payloads (%s)",
    async (order) => {
      const { owner, ext, ctxHandle, requests, reportError } =
        await createStartedBindHarness({ mode: "json" });
      const sharedPayload = {
        model: MAGPIE_MODEL.id,
        messages: [{ role: "user", content: "identical messages" }],
      };
      const { primaryHeaders, summaryHeaders } =
        await _prepareTwoPendingHeaders({
          ext,
          ctx: ctxHandle.ctx,
          preparedPayload: sharedPayload,
        });
      await _expectBlockedAmbiguousPair({
        order,
        primaryHeaders,
        summaryHeaders,
        primaryPayload: sharedPayload,
        summaryPayload: sharedPayload,
      });
      expect(requests).toHaveLength(0);
      const blocked = await finishResponseAndMessageEnd({
        ext,
        ctx: ctxHandle.ctx,
        promptTokens: 100,
      });
      _expectAmbiguousBlockedResult({ blocked, owner, reportError });
    },
  );

  it.each([
    {
      label: "idle-aux filtered + unchanged",
      withIdleAux: true,
      outgoingContent: "live primary",
    },
    {
      label: "idle-aux filtered + edited",
      withIdleAux: true,
      outgoingContent: "edited live primary",
    },
    {
      label: "raw headerless + unchanged",
      withIdleAux: false,
      outgoingContent: "live primary",
    },
  ])(
    "preserves a live primary header across an unrelated filtered fetch and another tagged auxiliary ($label)",
    async ({ withIdleAux, outgoingContent }) => {
      const { owner, ext, ctxHandle, handle, requests } =
        await createStartedBindHarness();
      let idle = withIdleAux;
      ctxHandle.ctx["isIdle"] = () => {
        return idle;
      };
      if (withIdleAux) {
        await ext.emit(
          "before_provider_headers",
          { type: "before_provider_headers", headers: {} },
          ctxHandle.ctx,
        );
        idle = false;
      }
      const primaryHeaders: Record<string, string> = {};
      await ext.emit(
        "before_provider_headers",
        { type: "before_provider_headers", headers: primaryHeaders },
        ctxHandle.ctx,
      );
      const accepted = await _finishLivePrimaryAfterPrePrepAux({
        ext,
        ctx: ctxHandle.ctx,
        primaryHeaders,
        outgoingContent,
      });
      expect(accepted).toBeUndefined();
      expect(owner.getFailure()).toBeUndefined();
      expect(requests).toHaveLength(3);
      expect(handle.session.getSnapshot().lastVerifiedInput).toBe(100);
    },
  );

  it("preserves independent lifetime of tagged and headerless auxiliary calls when a prepared run is canceled", async () => {
    const { owner, ext, ctxHandle, requests } =
      await createStartedBindHarness();
    const runAbort = new AbortController();
    ctxHandle.setSignal(runAbort.signal);
    const primaryPayload = {
      model: MAGPIE_MODEL.id,
      messages: [{ role: "user", content: "prepared primary" }],
    };
    await prepareTaggedPrimary({
      ext,
      ctx: ctxHandle.ctx,
      payload: primaryPayload,
    });
    runAbort.abort(new Error("primary canceled"));

    await sendTaggedSummary({
      ext,
      ctx: ctxHandle.ctx,
      content: "independent tagged summary",
    });
    const headerlessAux = await postSimpleChat("independent headerless aux");
    expect(headerlessAux.status).toBe(200);
    await headerlessAux.text();

    expect(requests).toHaveLength(2);
    expect(owner.getFailure()).toBeUndefined();
  });
});
