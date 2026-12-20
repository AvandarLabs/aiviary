import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  bindSession,
  getProcessSessionOwner,
} from "../src/runtime/session/bindSession.ts";

/** Reads `PI_PACKAGE_DIR` at the child extension entry boundary. */
function _readPackageDir(): string | undefined {
  const rawPackageDir = process.env["PI_PACKAGE_DIR"];
  return rawPackageDir !== undefined && rawPackageDir !== ""
    ? rawPackageDir
    : undefined;
}

/**
 * Called by pi to keep Magpie on its fixed local model, block session switches
 * outside its validated session directory before open, guard direct chat
 * attempts, coordinate the child lease and footer, and latch runtime failures.
 */
export default function magpieModelLock(pi: ExtensionAPI): void {
  bindSession({
    pi,
    owner: getProcessSessionOwner(),
    assertSession: assertBirdSession,
    getPackageDir: _readPackageDir,
    reportError: Output.error,
    reportWarning: Output.warning,
    onOneShotFailure: () => {
      process.exitCode = 1;
    },
  });
}
