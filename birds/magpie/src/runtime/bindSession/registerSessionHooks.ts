import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  onAgentRun,
  onAgentSettled,
  onInput,
  onToolCall,
  onTurnStart,
} from "./agentGuardHookHelpers.ts";
import type { BoundRuntime } from "./bindSession.types.ts";
import { onMessageEnd } from "./onMessageEnd.ts";
import {
  onAfterProviderResponse,
  onBeforeProviderHeaders,
  onBeforeProviderRequest,
  onProviderStreamEvent,
} from "./providerHookHelpers.ts";
import {
  onModelSelect,
  onSessionBeforeSwitch,
  onSessionCompact,
  onSessionShutdown,
  onSessionStart,
  onSessionTree,
} from "./sessionEventHookHelpers.ts";

/** Registers one handler on `pi` and tracks its unsubscribe immediately. */
function _registerOn(
  options: Readonly<{
    runtime: BoundRuntime;
    unsubscribe: (() => void) | undefined;
  }>,
): void {
  if (typeof options.unsubscribe === "function") {
    options.runtime.unsubscribes.push(options.unsubscribe);
  }
}

/** Registers session lifecycle and model-selection handlers on `pi`. */
function _registerLifecycleHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const track = (unsubscribe: (() => void) | undefined) => {
    _registerOn({ runtime, unsubscribe });
  };
  track(
    pi.on("session_before_switch", (event, ctx) => {
      return onSessionBeforeSwitch({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("session_start", (_event, ctx) => {
      return onSessionStart({ runtime, ctx });
    }),
  );
  track(
    pi.on("model_select", (event, ctx) => {
      return onModelSelect({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("session_compact", () => {
      onSessionCompact(runtime);
    }),
  );
  track(
    pi.on("session_compact_failed", () => {
      onSessionCompact(runtime);
    }),
  );
  track(
    pi.on("session_tree", () => {
      onSessionTree(runtime);
    }),
  );
  track(
    pi.on("session_shutdown", (event, ctx) => {
      return onSessionShutdown({ runtime, event, ctx });
    }),
  );
}

/** Registers provider request, response, and stream observation handlers. */
function _registerProviderHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const track = (unsubscribe: (() => void) | undefined) => {
    _registerOn({ runtime, unsubscribe });
  };
  track(
    pi.on("before_provider_headers", (event, ctx) => {
      onBeforeProviderHeaders({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("before_provider_request", (event, ctx) => {
      return onBeforeProviderRequest({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("after_provider_response", (_event, ctx) => {
      onAfterProviderResponse({ runtime, ctx });
    }),
  );
  track(
    pi.on("provider_stream_event", (event, ctx) => {
      onProviderStreamEvent({ runtime, event, ctx });
    }),
  );
}

/** Registers input, agent, message, settlement, and tool guard handlers. */
function _registerGuardHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const track = (unsubscribe: (() => void) | undefined) => {
    _registerOn({ runtime, unsubscribe });
  };
  const onAgentStart = (_event: unknown, ctx: ExtensionContext): void => {
    onAgentRun({ runtime, ctx });
  };
  track(
    pi.on("input", (_event, ctx) => {
      return onInput({ runtime, ctx });
    }),
  );
  track(pi.on("before_agent_start", onAgentStart));
  track(pi.on("agent_start", onAgentStart));
  track(
    pi.on("turn_start", (_event, ctx) => {
      onTurnStart({ runtime, ctx });
    }),
  );
  track(
    pi.on("message_end", (event, ctx) => {
      return onMessageEnd({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("tool_call", (_event, ctx) => {
      return onToolCall({ runtime, ctx });
    }),
  );
  track(
    pi.on("agent_settled", (event, ctx) => {
      onAgentSettled({ runtime, event, ctx });
    }),
  );
}

/** Registers all session, provider, and guard extension hooks for `runtime`. */
export function registerSessionHooks(runtime: BoundRuntime): void {
  _registerLifecycleHandlers(runtime);
  _registerProviderHandlers(runtime);
  _registerGuardHandlers(runtime);
}
