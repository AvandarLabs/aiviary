import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindGuards } from "../src/guards/bindGuards/bindGuards.ts";
import type { ReadChecksResult } from "../src/guards/bindGuards/bindGuards.types.ts";
import { parseChecks } from "../src/guards/evidence/declarations/declarationsHelpers.ts";
import {
  bindSession,
  getProcessSessionOwner,
  retainProcessAdmissionGate,
} from "../src/runtime/bindSession/bindSession.ts";
import type { SessionOwner } from "../src/runtime/session/session.ts";

const _MAGPIE_CHECKS_FLAG = "magpie-checks";
const _MAGPIE_CHECKS_PIN_SYMBOL = Symbol.for(
  "avandar.magpie.checksLaunchPin.v1",
);

type LaunchChecksPin = {
  rawLaunchCwd: string;
  resolvedPromise: Promise<ReadChecksResult> | undefined;
};

/** Reads `PI_PACKAGE_DIR` at the child extension entry boundary. */
function _readPackageDir(): string | undefined {
  const rawPackageDir = process.env["PI_PACKAGE_DIR"];
  return rawPackageDir !== undefined && rawPackageDir !== ""
    ? rawPackageDir
    : undefined;
}

/** Marks the current process exit code nonzero on failed one-shot runs. */
function _markOneShotExit(): void {
  process.exitCode = 1;
}

/** Safely reads the child process's initial working directory once. */
function _readInitialProcessCwd(): string {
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
function _ensureLaunchChecksPin(owner: SessionOwner): LaunchChecksPin {
  const pinStore = _getLaunchChecksPinStore();
  const existing = pinStore.get(owner);
  if (existing !== undefined) {
    return existing;
  }
  const created: LaunchChecksPin = {
    rawLaunchCwd: _readInitialProcessCwd(),
    resolvedPromise: undefined,
  };
  pinStore.set(owner, created);
  return created;
}

/** Parses `--magpie-checks` once and canonicalizes the launch cwd. */
async function _loadLaunchChecks(
  options: Readonly<{ pi: ExtensionAPI; rawLaunchCwd: string }>,
): Promise<ReadChecksResult> {
  const selection = parseChecks(options.pi.getFlag(_MAGPIE_CHECKS_FLAG));
  const launchCwd =
    options.rawLaunchCwd === ""
      ? ""
      : await realpath(resolve(options.rawLaunchCwd)).catch(() => {
          return "";
        });
  return Object.freeze({ selection, launchCwd });
}

/** Reads and pins the first selection and canonical launch cwd for owner. */
function _readPinnedChecks(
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

/**
 * Called by pi to keep Magpie on its fixed local model, block session switches
 * outside its validated session directory before open, guard direct chat
 * attempts, coordinate the child lease and footer, latch runtime failures,
 * register the `--magpie-checks` flag, and bind run guards and evidence checks
 * once per session.
 */
export default function magpieModelLock(pi: ExtensionAPI): void {
  const owner = getProcessSessionOwner();
  const { session } = bindSession({
    pi,
    owner,
    assertSession: assertBirdSession,
    getPackageDir: _readPackageDir,
    reportError: Output.error,
    reportWarning: Output.warning,
    onOneShotFailure: _markOneShotExit,
  });
  try {
    pi.registerFlag(_MAGPIE_CHECKS_FLAG, {
      type: "string",
      description: "JSON array of local checks",
    });
    const launchPin = _ensureLaunchChecksPin(owner);
    bindGuards({
      pi,
      session,
      packageDir: _readPackageDir(),
      readChecks: () => {
        return _readPinnedChecks({ pi, pin: launchPin });
      },
      reportError: Output.error,
      reportSuccess: Output.success,
      reportWarning: Output.warning,
      onOneShotFailure: _markOneShotExit,
    });
  } catch (error: unknown) {
    void session.dispose().catch(() => {});
    retainProcessAdmissionGate({
      owner,
      reportError: Output.error,
      onOneShotFailure: _markOneShotExit,
      cause: error,
    });
    throw error;
  }
}
