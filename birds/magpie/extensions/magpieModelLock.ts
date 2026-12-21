import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindGuards } from "../src/guards/bindGuards/bindGuards.ts";
import {
  bindSession,
  getProcessSessionOwner,
} from "../src/runtime/bindSession/bindSession.ts";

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

/**
 * Called by pi to keep Magpie on its fixed local model, block session switches
 * outside its validated session directory before open, guard direct chat
 * attempts, coordinate the child lease and footer, latch runtime failures, and
 * bind M4 run guards and budgets once per session.
 */
export default function magpieModelLock(pi: ExtensionAPI): void {
  const { session } = bindSession({
    pi,
    owner: getProcessSessionOwner(),
    assertSession: assertBirdSession,
    getPackageDir: _readPackageDir,
    reportError: Output.error,
    reportWarning: Output.warning,
    onOneShotFailure: _markOneShotExit,
  });
  bindGuards({
    pi,
    session,
    packageDir: _readPackageDir(),
    reportError: Output.error,
    onOneShotFailure: _markOneShotExit,
  });
}
