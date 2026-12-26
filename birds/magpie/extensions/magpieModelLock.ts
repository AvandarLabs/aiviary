import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BuildArgvParseResult } from "../src/delivery/buildChild/buildChild.types.ts";
import {
  MAGPIE_BUILD_RPC_FLAG,
  parseBuildLaunchFromArgv,
} from "../src/delivery/buildChild/buildChildArgvHelpers.ts";
import { readStepFile } from "../src/delivery/buildChild/stepFileHelpers.ts";
import { bindGuards } from "../src/guards/bindGuards/bindGuards.ts";
import type { ReadChecksResult } from "../src/guards/bindGuards/bindGuards.types.ts";
import { parseChecks } from "../src/guards/evidence/declarations/declarationsHelpers.ts";
import type { PlanningArgvParseResult } from "../src/planning/readPolicy/readPolicy.types.ts";
import {
  MAGPIE_PLAN_RPC_FLAG,
  parsePlanningLaunchFromArgv,
} from "../src/planning/readPolicy/readPolicyArgvHelpers.ts";
import {
  bindSession,
  getProcessSessionOwner,
  retainProcessAdmissionGate,
} from "../src/runtime/bindSession/bindSession.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../src/runtime/session/buildStatus.ts";
import { MAGPIE_PLAN_PIN_SYMBOL } from "../src/runtime/bindSession/bindSession.constants.ts";
import type { RpcChildHooks } from "../src/rpcChild/rpcChild.types.ts";
import type {
  ChildSession,
  SessionOwner,
} from "../src/runtime/session/session.ts";

const _MAGPIE_CHECKS_FLAG = "magpie-checks";
const _MAGPIE_CHECKS_PIN_SYMBOL = Symbol.for(
  "avandar.magpie.checksLaunchPin.v1",
);

type LaunchChecksPin = {
  rawLaunchCwd: string;
  resolvedPromise: Promise<ReadChecksResult> | undefined;
};

type PinnedModeLabel = RpcChildHooks["label"];

type ProcessModePin =
  | { kind: "ordinary" }
  | { kind: "pinned"; mode: PinnedModeLabel };

type PinnedLaunch =
  | Exclude<PlanningArgvParseResult, { kind: "invalid" }>
  | Exclude<BuildArgvParseResult, { kind: "invalid" }>
  | { kind: "invalid"; mode: PinnedModeLabel; reason: string };

const _PINNED_MODE_FIXES: Readonly<Record<PinnedModeLabel, string>> = {
  planning: "Start a new planning invocation with `magpie --magpie-plan`.",
  build: "Resume the build with `magpie --magpie-build --resume <build-id>`.",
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

/** Returns the process-wide mode pin store keyed by owner. */
function _getModePinStore(): WeakMap<SessionOwner, ProcessModePin> {
  const existing: unknown = Reflect.get(globalThis, MAGPIE_PLAN_PIN_SYMBOL);
  if (existing instanceof WeakMap) {
    // Runtime instanceof cannot prove WeakMap type params for this symbol.
    return existing;
  }
  const createdPinStore = new WeakMap<SessionOwner, ProcessModePin>();
  Reflect.set(globalThis, MAGPIE_PLAN_PIN_SYMBOL, createdPinStore);
  return createdPinStore;
}

/** Confirms parsed pi flags at `session_start` match the pinned token. */
function _verifyPinnedPlanningFlags(
  options: Readonly<{ pi: ExtensionAPI; expectedToken: string }>,
): { ok: true } | { ok: false; reason: string } {
  if (options.pi.getFlag(_MAGPIE_CHECKS_FLAG) !== undefined) {
    return {
      ok: false,
      reason: "Mixed planning RPC and --magpie-checks mode is not permitted.",
    };
  }
  if (options.pi.getFlag(MAGPIE_PLAN_RPC_FLAG) !== options.expectedToken) {
    return {
      ok: false,
      reason:
        "Parsed --magpie-plan-rpc flag did not match the pinned planning token.",
    };
  }
  return { ok: true };
}

/**
 * Confirms that pi parsed the pinned build token and no flag of another mode.
 */
function _verifyPinnedBuildFlags(
  options: Readonly<{ pi: ExtensionAPI; expectedToken: string }>,
): { ok: true } | { ok: false; reason: string } {
  const { pi, expectedToken } = options;
  const mixedFlag = [_MAGPIE_CHECKS_FLAG, MAGPIE_PLAN_RPC_FLAG].find((flag) => {
    return pi.getFlag(flag) !== undefined;
  });
  if (mixedFlag !== undefined) {
    return {
      ok: false,
      reason: `Mixed build RPC and --${mixedFlag} mode is not permitted.`,
    };
  }
  return pi.getFlag(MAGPIE_BUILD_RPC_FLAG) === expectedToken
    ? { ok: true }
    : {
        ok: false,
        reason: `Parsed --${MAGPIE_BUILD_RPC_FLAG} flag did not match the pinned build token.`,
      };
}

type FailPinnedLaunchOptions = {
  pi: ExtensionAPI;
  session: ChildSession;
  mode: PinnedModeLabel;
  code: string;
  reason: string;
};

/** Latches a pinned launch or replacement failure without coding fallback. */
function _failPinnedLaunch(options: Readonly<FailPinnedLaunchOptions>): void {
  options.pi.on("session_start", async (_event, context) => {
    context.ui.setStatus(
      MAGPIE_RUNTIME_STATUS_KEY,
      options.session.getStatus(),
    );
  });
  options.session.fail({
    available: false,
    code: options.code,
    message: options.reason,
    fix: _PINNED_MODE_FIXES[options.mode],
  });
}

type BindPlanningGuardsOptions = {
  pi: ExtensionAPI;
  session: ChildSession;
  runId: string;
  correlation: string;
  token: string;
};

/** Binds guard-only planning mode once for a pinned planning child. */
function _bindPlanningGuards(
  options: Readonly<BindPlanningGuardsOptions>,
): void {
  const { pi, session, runId, correlation, token } = options;
  bindGuards({
    pi,
    session,
    packageDir: _readPackageDir(),
    planning: {
      runId,
      correlation,
      launchCwd: _readInitialProcessCwd(),
      verifyLaunchFlags: () => {
        return _verifyPinnedPlanningFlags({ pi, expectedToken: token });
      },
    },
    reportError: Output.error,
    reportSuccess: Output.success,
    reportWarning: Output.warning,
    onOneShotFailure: _markOneShotExit,
  });
}

/** Binds build mode once for a pinned build child. */
function _bindBuildGuards(
  options: Readonly<{
    pi: ExtensionAPI;
    session: ChildSession;
    buildId: string;
    nonce: string;
    token: string;
  }>,
): void {
  const { pi, session, buildId, nonce, token } = options;
  bindGuards({
    pi,
    session,
    packageDir: _readPackageDir(),
    build: {
      buildId,
      nonce,
      launchCwd: _readInitialProcessCwd(),
      verifyLaunchFlags: () => {
        return _verifyPinnedBuildFlags({ pi, expectedToken: token });
      },
      readStep: ({ scope }) => {
        return readStepFile({ scope, buildId });
      },
    },
    reportError: Output.error,
    reportSuccess: Output.success,
    reportWarning: Output.warning,
    onOneShotFailure: _markOneShotExit,
  });
}

/** Binds ordinary evidence guards for a child without a pinned mode. */
function _bindOrdinaryGuards(
  options: Readonly<{
    pi: ExtensionAPI;
    owner: SessionOwner;
    session: ChildSession;
  }>,
): void {
  const { pi, owner, session } = options;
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
}

/** Reads which mode the child's arguments ask for. */
function _parsePinnedLaunch(argv: readonly string[]): PinnedLaunch {
  const planning = parsePlanningLaunchFromArgv(argv);
  if (planning.kind !== "ordinary") {
    return planning.kind === "invalid"
      ? { ...planning, mode: "planning" }
      : planning;
  }
  const build = parseBuildLaunchFromArgv(argv);
  return build.kind === "invalid" ? { ...build, mode: "build" } : build;
}

/** Returns the pinned mode that `launch` asks for, even if it is invalid. */
function _getLaunchMode(
  launch: Readonly<PinnedLaunch>,
): PinnedModeLabel | undefined {
  if (launch.kind === "ordinary") {
    return undefined;
  }
  return launch.kind === "invalid" ? launch.mode : launch.kind;
}

/** Binds the guards of a child's first session in the mode it asked for. */
function _bindFirstSession(
  options: Readonly<{
    pi: ExtensionAPI;
    owner: SessionOwner;
    session: ChildSession;
    launch: PinnedLaunch;
  }>,
): void {
  const { pi, owner, session, launch } = options;
  if (launch.kind === "invalid") {
    _failPinnedLaunch({
      pi,
      session,
      mode: launch.mode,
      code: `${launch.mode}-launch-invalid`,
      reason: `Magpie refused invalid ${launch.mode} RPC launch: ${launch.reason}`,
    });
    return;
  }
  if (launch.kind === "planning") {
    _bindPlanningGuards({ pi, session, ...launch });
    return;
  }
  if (launch.kind === "build") {
    _bindBuildGuards({ pi, session, ...launch });
    return;
  }
  _bindOrdinaryGuards({ pi, owner, session });
}

/**
 * Pins planning, build, or ordinary mode once per owner and binds guards.
 *
 * A planning or build child has one session. Any later one is refused, even if
 * its arguments changed, so it can never become an ordinary session.
 */
function _bindModeGuards(
  options: Readonly<{
    pi: ExtensionAPI;
    owner: SessionOwner;
    session: ChildSession;
  }>,
): void {
  const { pi, owner, session } = options;
  const pinStore = _getModePinStore();
  const existingPin = pinStore.get(owner);
  const launch = _parsePinnedLaunch(process.argv.slice(2));
  const launchMode = _getLaunchMode(launch);
  if (existingPin === undefined) {
    pinStore.set(
      owner,
      launchMode === undefined
        ? { kind: "ordinary" }
        : { kind: "pinned", mode: launchMode },
    );
    _bindFirstSession({ ...options, launch });
    return;
  }
  const refusedMode =
    existingPin.kind === "pinned" ? existingPin.mode : launchMode;
  if (refusedMode === undefined) {
    _bindOrdinaryGuards(options);
    return;
  }
  pinStore.set(owner, { kind: "pinned", mode: refusedMode });
  _failPinnedLaunch({
    pi,
    session,
    mode: refusedMode,
    code: `${refusedMode}-replacement-refused`,
    reason: `Magpie refused session replacement in ${refusedMode} mode.`,
  });
}

/**
 * Called by pi to keep Magpie on its fixed local model, block session switches
 * outside its validated session directory before open, guard direct chat
 * attempts, coordinate the child lease and footer, latch runtime failures,
 * register the `--magpie-checks` flag and the internal `--magpie-plan-rpc` and
 * `--magpie-build-rpc` flags, and bind run guards with evidence checks,
 * read-only planning, or a build's steps once per session.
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
    pi.registerFlag(MAGPIE_PLAN_RPC_FLAG, {
      type: "string",
      description: "Internal Magpie planning RPC correlation token",
    });
    pi.registerFlag(MAGPIE_BUILD_RPC_FLAG, {
      type: "string",
      description: "Internal Magpie build RPC launch token",
    });
    _bindModeGuards({ pi, owner, session });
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
