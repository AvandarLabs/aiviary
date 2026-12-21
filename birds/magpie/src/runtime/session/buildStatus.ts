import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";

const GIB = 2 ** 30;
const PRESCRIBED_MODEL_LABEL = `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`;

/** Footer status key used by Magpie's child runtime extension. */
export const MAGPIE_RUNTIME_STATUS_KEY = "magpie-runtime" as const;

/** Health indicator rendered in Magpie's child runtime footer status. */
export type SessionStatusHealth = "blocked" | "waiting" | "ready";

/** Inputs formatted into Magpie's child runtime footer status string. */
export type BuildStatusOptions = {
  health: SessionStatusHealth;
  lastVerifiedInput?: number;
  activeContextWindow?: number;
  loadedBytes?: number;
};

/** Formats a positive safe integer or falls back to `?`. */
function _formatPositiveCount(value: number | undefined): string {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? `${value}`
    : "?";
}

/** Formats loaded bytes in GiB with one decimal or falls back to `? GiB`. */
function _formatLoadedGiB(bytes: number | undefined): string {
  return bytes !== undefined && Number.isSafeInteger(bytes) && bytes > 0
    ? `${(bytes / GIB).toFixed(1)} GiB`
    : "? GiB";
}

/**
 * Formats Magpie's child runtime status line for footer or stderr reporting.
 *
 * Renders health, prescribed model, last verified input over verified active
 * context window, and loaded VRAM size in GiB with one decimal place (for
 * example `ready · ollama/inkling-2-mini-128k · ?/131072 · 22.0 GiB`).
 */
export function buildStatus(options: Readonly<BuildStatusOptions>): string {
  const inputLabel = _formatPositiveCount(options.lastVerifiedInput);
  const windowLabel = _formatPositiveCount(options.activeContextWindow);
  const memoryLabel = _formatLoadedGiB(options.loadedBytes);
  return `${options.health} · ${PRESCRIBED_MODEL_LABEL} · ${inputLabel}/${windowLabel} · ${memoryLabel}`;
}
