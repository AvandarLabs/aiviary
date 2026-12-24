import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindGuards } from "../src/guards/bindGuards/bindGuards.ts";
import type { ReadChecksResult } from "../src/guards/bindGuards/bindGuards.types.ts";
import { parseChecks } from "../src/guards/evidence/declarations/declarationsHelpers.ts";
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

type PlanningProcessPin =
  | { kind: "ordinary" }
  | { kind: "planning"; token: string }
  | { kind: "failed"; reason: string };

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

/** Returns the process-wide planning pin store keyed by owner. */
function _getPlanningPinStore(): WeakMap<SessionOwner, PlanningProcessPin> {
  const existing: unknown = Reflect.get(globalThis, MAGPIE_PLAN_PIN_SYMBOL);
  if (existing instanceof WeakMap) {
    // Runtime instanceof cannot prove WeakMap type params for this symbol.
    return existing as WeakMap<SessionOwner, PlanningProcessPin>;
  }
  const created = new WeakMap<SessionOwner, PlanningProcessPin>();
  Reflect.set(globalThis, MAGPIE_PLAN_PIN_SYMBOL, created);
  return created;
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

type FailPlanningLaunchOptions = {
  pi: ExtensionAPI;
  owner: SessionOwner;
  session: ChildSession;
  code: string;
  reason: string;
};

/** Latches a planning launch or replacement failure without coding fallback. */
function _failPlanningLaunch(
  options: Readonly<FailPlanningLaunchOptions>,
): void {
  _getPlanningPinStore().set(options.owner, {
    kind: "failed",
    reason: options.reason,
  });
  options.pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setStatus(MAGPIE_RUNTIME_STATUS_KEY, options.session.getStatus());
  });
  options.session.fail({
    available: false,
    code: options.code,
    message: options.reason,
    fix: "Start a new planning invocation with `magpie --magpie-plan`.",
  });
}

type BindPlanningGuardsOptions = {
  pi: ExtensionAPI;
  owner: SessionOwner;
  session: ChildSession;
  runId: string;
  correlation: string;
  token: string;
};

/** Binds guard-only planning mode once for a pinned planning child. */
function _bindPlanningGuards(
  options: Readonly<BindPlanningGuardsOptions>,
): void {
  const { pi, owner, session, runId, correlation, token } = options;
  _getPlanningPinStore().set(owner, { kind: "planning", token });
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

/** Binds ordinary evidence guards for a non-planning child process. */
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

/** Pins planning or ordinary mode once per owner and binds guards. */
function _bindModeGuards(
  options: Readonly<{
    pi: ExtensionAPI;
    owner: SessionOwner;
    session: ChildSession;
  }>,
): void {
  const { pi, owner, session } = options;
  const planStore = _getPlanningPinStore();
  const existingPlanPin = planStore.get(owner);
  const argvPlan = parsePlanningLaunchFromArgv(process.argv.slice(2));
  if (existingPlanPin !== undefined) {
    if (existingPlanPin.kind !== "ordinary" || argvPlan.kind !== "ordinary") {
      _failPlanningLaunch({
        pi,
        owner,
        session,
        code: "planning-replacement-refused",
        reason: "Magpie refused session replacement in planning mode.",
      });
      return;
    }
    _bindOrdinaryGuards(options);
    return;
  }
  if (argvPlan.kind === "invalid") {
    _failPlanningLaunch({
      pi,
      owner,
      session,
      code: "planning-launch-invalid",
      reason: `Magpie refused invalid planning RPC launch: ${argvPlan.reason}`,
    });
    return;
  }
  if (argvPlan.kind === "planning") {
    _bindPlanningGuards({ ...options, ...argvPlan });
    return;
  }
  planStore.set(owner, { kind: "ordinary" });
  _bindOrdinaryGuards(options);
}

/**
 * Called by pi to keep Magpie on its fixed local model, block session switches
 * outside its validated session directory before open, guard direct chat
 * attempts, coordinate the child lease and footer, latch runtime failures,
 * register the `--magpie-checks` and internal `--magpie-plan-rpc` flags, and
 * bind run guards and either evidence checks or read-only planning once per
 * session.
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
