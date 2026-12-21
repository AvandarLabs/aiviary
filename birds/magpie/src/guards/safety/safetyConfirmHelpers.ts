import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const _CONFIRM_MAX_TIMEOUT_MS = 60_000;
const _MAX_DISPLAY_ACTION_CHARS = 80;
const _MAX_DISPLAY_TARGET_CHARS = 320;
const _CONFIRM_ERROR_SENTINEL = Symbol("confirm-error");

/**
 * Escapes backslashes, control, ANSI, and bidi characters for safe display.
 *
 * Used wherever untrusted paths or labels appear in user-facing text, for
 * example confirmation dialogs (`formatConfirmPrompt`) and hand-back reports.
 */
export function escapeForDisplay(rawText: string): string {
  return [...rawText]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      if (character === "\\") {
        return "\\\\";
      }
      if (character === "\n") {
        return "\\n";
      }
      if (character === "\r") {
        return "\\r";
      }
      if (character === "\t") {
        return "\\t";
      }
      const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
      const isLineSep = code === 0x2028 || code === 0x2029;
      const isZeroWidth =
        code === 0x200b ||
        code === 0x200c ||
        code === 0x200d ||
        code === 0xfeff;
      const isBidi =
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069) ||
        code === 0x200e ||
        code === 0x200f ||
        code === 0x061c;
      if (isControl && code <= 0xff) {
        return `\\x${code.toString(16).padStart(2, "0")}`;
      }
      if (isControl || isLineSep || isZeroWidth || isBidi) {
        return `\\u${code.toString(16).padStart(4, "0")}`;
      }
      return character;
    })
    .join("");
}

/** Escapes leading and trailing ASCII spaces to expose boundary spacing. */
function _escapeBoundarySpaces(text: string): string {
  return text.replace(/^ +| +$/g, (match) => {
    return "\\x20".repeat(match.length);
  });
}

/**
 * Formats an escaped, bounded confirm title and body, or fails if ambiguous.
 *
 * Called by `requestOperationConfirm` before invoking `ctx.ui.confirm`.
 */
export function formatConfirmPrompt(
  options: Readonly<{ action: string; target: string }>,
):
  | { ok: true; title: string; message: string }
  | { ok: false; reason: string } {
  if (options.action.trim() === "" || options.target.trim() === "") {
    return {
      ok: false,
      reason: "Blocked: action or target cannot be displayed unambiguously.",
    };
  }
  const escapedAction = _escapeBoundarySpaces(
    escapeForDisplay(options.action.trim()),
  );
  const escapedTarget = _escapeBoundarySpaces(escapeForDisplay(options.target));
  if (
    escapedAction.length > _MAX_DISPLAY_ACTION_CHARS ||
    escapedTarget.length > _MAX_DISPLAY_TARGET_CHARS
  ) {
    return {
      ok: false,
      reason: "Blocked: action or target exceeds unambiguous display bounds.",
    };
  }
  return {
    ok: true,
    title: `Magpie confirm: ${escapedAction}`,
    message: `Allow ${escapedAction} on:\n${escapedTarget}`,
  };
}

/**
 * Checks run currency, cancellation signal, and positive remaining budget.
 *
 * Called by `authorize` and `requestOperationConfirm` before and after waits.
 */
export function checkGuardLiveness(
  options: Readonly<{
    ctx: ExtensionContext;
    remainingMs: () => number;
    isCurrent: () => boolean;
  }>,
): { ok: true; remaining: number } | { ok: false; reason: string } {
  if (options.isCurrent() !== true) {
    return { ok: false, reason: "Blocked: session is no longer current." };
  }
  if (options.ctx.signal?.aborted === true) {
    return { ok: false, reason: "Blocked: run was cancelled." };
  }
  const remaining = options.remainingMs();
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return { ok: false, reason: "Blocked: run time budget exhausted." };
  }
  return { ok: true, remaining };
}

/** Verifies interactive TUI/RPC confirmation UI availability. */
function _hasInteractiveConfirmUi(ctx: ExtensionContext): boolean {
  const isInteractiveMode = ctx.mode === "tui" || ctx.mode === "rpc";
  return (
    isInteractiveMode &&
    ctx.hasUI === true &&
    typeof ctx.ui?.confirm === "function"
  );
}

/** Options for requesting a single bounded user confirmation dialog. */
export type RequestOperationConfirmOptions = {
  action: string;
  target: string;
  ctx: ExtensionContext;
  remainingMs: () => number;
  isCurrent: () => boolean;
};

/** Prompts the interactive UI and validates post-wait liveness and approval. */
async function _invokeConfirmDialog(
  options: Readonly<{
    request: RequestOperationConfirmOptions;
    prompt: { title: string; message: string };
    timeout: number;
  }>,
): Promise<{ approved: true } | { approved: false; reason: string }> {
  const { request, prompt, timeout } = options;
  const decision: unknown = await request.ctx.ui
    .confirm(prompt.title, prompt.message, {
      signal: request.ctx.signal,
      timeout,
    })
    .catch(() => {
      return _CONFIRM_ERROR_SENTINEL;
    });
  if (decision === _CONFIRM_ERROR_SENTINEL) {
    return {
      approved: false,
      reason: `Blocked ${request.action}: confirmation failed or timed out.`,
    };
  }
  const after = checkGuardLiveness(request);
  if (!after.ok) {
    return { approved: false, reason: after.reason };
  }
  return decision === true
    ? { approved: true }
    : {
        approved: false,
        reason: `Blocked ${request.action}: confirmation was declined.`,
      };
}

/**
 * Requests a single fresh user confirmation via TUI/RPC `ctx.ui.confirm`,
 * requiring literal `true` and rechecking session currency, cancellation, and
 * remaining time before and after waiting.
 *
 * Called by `authorize` and `bashAuthorizeHelpers`.
 */
export async function requestOperationConfirm(
  options: Readonly<RequestOperationConfirmOptions>,
): Promise<{ approved: true } | { approved: false; reason: string }> {
  const before = checkGuardLiveness(options);
  if (!before.ok) {
    return { approved: false, reason: before.reason };
  }
  if (!_hasInteractiveConfirmUi(options.ctx)) {
    return {
      approved: false,
      reason: `Blocked ${options.action}: interactive confirmation is unavailable.`,
    };
  }
  const formatted = formatConfirmPrompt({
    action: options.action,
    target: options.target,
  });
  if (!formatted.ok) {
    return { approved: false, reason: formatted.reason };
  }
  const timeout = Math.min(_CONFIRM_MAX_TIMEOUT_MS, before.remaining);
  return _invokeConfirmDialog({ request: options, prompt: formatted, timeout });
}
