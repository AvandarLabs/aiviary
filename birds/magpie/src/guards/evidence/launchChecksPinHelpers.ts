import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionOwner } from "../../runtime/session/session.types.ts";
import type { ReadChecksResult } from "../bindGuards/bindGuards.types.ts";
import { parseChecks } from "./declarations/declarationsHelpers.ts";

/** Name of the flag that declares a launch's checks. */
export const MAGPIE_CHECKS_FLAG = "magpie-checks";

const _MAGPIE_CHECKS_PIN_SYMBOL = Symbol.for(
  "avandar.magpie.checksLaunchPin.v1",
);

type LaunchChecksPin = {
  rawLaunchCwd: string;
  resolvedPromise: Promise<ReadChecksResult> | undefined;
};

/** Safely reads the child process's initial working directory once. */
export function readInitialProcessCwd(): string {
  try {
    return process.cwd();
  } catch {
    return "";
  }
}

/** Returns the process-wide launch checks pin store keyed by owner. */
function _getLaunchChecksPinStore(): WeakMap<SessionOwner, LaunchChecksPin> {
  const existing: unknown = Reflect.get(globalThis, _MAGPIE_CHECKS_PIN_SYMBOL);
  if (existing instanceof WeakMap) {
    // Runtime instanceof cannot prove WeakMap type params for this symbol.
    return existing as WeakMap<SessionOwner, LaunchChecksPin>;
  }
  const created = new WeakMap<SessionOwner, LaunchChecksPin>();
  Reflect.set(globalThis, _MAGPIE_CHECKS_PIN_SYMBOL, created);
  return created;
}

/** Pins the launch `process.cwd()` once per child process `SessionOwner`. */
export function ensureLaunchChecksPin(owner: SessionOwner): LaunchChecksPin {
  const pinStore = _getLaunchChecksPinStore();
  const existing = pinStore.get(owner);
  if (existing !== undefined) {
    return existing;
  }
  const created: LaunchChecksPin = {
    rawLaunchCwd: readInitialProcessCwd(),
    resolvedPromise: undefined,
  };
  pinStore.set(owner, created);
  return created;
}

/** Parses `--magpie-checks` once and canonicalizes the launch cwd. */
async function _loadLaunchChecks(
  options: Readonly<{ pi: ExtensionAPI; rawLaunchCwd: string }>,
): Promise<ReadChecksResult> {
  const selection = parseChecks(options.pi.getFlag(MAGPIE_CHECKS_FLAG));
  const launchCwd =
    options.rawLaunchCwd === ""
      ? ""
      : await realpath(resolve(options.rawLaunchCwd)).catch(() => {
          return "";
        });
  return Object.freeze({ selection, launchCwd });
}

/** Reads and pins the first selection and canonical launch cwd for owner. */
export function readPinnedChecks(
  options: Readonly<{ pi: ExtensionAPI; pin: LaunchChecksPin }>,
): Promise<ReadChecksResult> {
  if (options.pin.resolvedPromise === undefined) {
    options.pin.resolvedPromise = _loadLaunchChecks({
      pi: options.pi,
      rawLaunchCwd: options.pin.rawLaunchCwd,
    });
  }
  return options.pin.resolvedPromise;
}
