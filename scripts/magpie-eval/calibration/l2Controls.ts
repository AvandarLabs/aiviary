import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Arm } from "../barePi/barePi.ts";
import { createMeter } from "../meter/meter.ts";
import type { ProcessExitInfo } from "../meter/meter.ts";
import { getLocalUpstreamFromUrl, startRelay } from "../relay/relay.ts";
import {
  assertExpectedLoadedModel,
  assertExpectedModelPrecheck,
  createPinnedOllamaClient,
  getInstalledPinnedModelFromTags,
  getLoadedPinnedModelFromRunning,
  observeInstalledModelMetadata,
  observeLoadedModelMetadata,
  parseOllamaModelList,
  PINNED_OLLAMA_ACTIVE_CONTEXT,
  PINNED_OLLAMA_MODEL_DIGEST,
} from "../shared/ollamaClient.ts";
import type {
  AssertExpectedLoadedModelOptions,
  InstalledModelMetadata,
  LoadedModelMetadata,
  OllamaModelRecord,
  OllamaResidencyClient,
} from "../shared/ollamaClient.ts";
import { isWorkerExitSignal } from "../shared/primitives.ts";
import type { L2ControlVerification } from "./calibrationTypes.ts";
import {
  didObserveSuccessfulVccRecall,
  hasNonEmptySessionJsonl,
  verifyObserveLogLocalRoutes,
} from "./l2ControlProcess/controlProcessVerifyHelpers.ts";
import {
  readAndVerifyProbeRoutes,
  spawnArmControlChild,
} from "./l2ControlProcess/l2ControlProcess.ts";
import {
  BARE_EDIT_PROMPT,
  CONTROL_NOTE_EXPECTED,
  CONTROL_NOTE_FILE,
  CONTROL_NOTE_INITIAL,
  DEFAULT_CONTROL_TIMEOUT_MS,
  DEFAULT_MAX_STDOUT_BYTES,
  LEGACY_EDIT_AND_RECALL_PROMPT,
} from "./l2ControlTypes.ts";
import type {
  ArmControlOutcome,
  DisposableArmControlOptions,
  EvaluateArmControlOutcomeOptions,
  RunLiveL2ControlsOptions,
  SpawnedArmControlResult,
  StartL2ControlRelayOptions,
} from "./l2ControlTypes.ts";

export {
  assertExpectedLoadedModel,
  assertExpectedModelPrecheck,
  createPinnedOllamaClient,
  getInstalledPinnedModelFromTags,
  getLoadedPinnedModelFromRunning,
  observeInstalledModelMetadata,
  observeLoadedModelMetadata,
  parseOllamaModelList,
  PINNED_OLLAMA_ACTIVE_CONTEXT,
  PINNED_OLLAMA_MODEL_DIGEST,
  verifyObserveLogLocalRoutes,
};
export type {
  AssertExpectedLoadedModelOptions,
  InstalledModelMetadata,
  LoadedModelMetadata,
  OllamaModelRecord,
  OllamaResidencyClient,
  RunLiveL2ControlsOptions,
};

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_UPSTREAM = new URL("http://127.0.0.1:11434");

/** Starts a relay bound to `meter` for one disposable L2 control arm run. */
function _startL2ControlRelay(
  options: Readonly<StartL2ControlRelayOptions>,
): ReturnType<typeof startRelay> {
  return startRelay({
    upstream: options.upstream,
    arm: options.arm,
    root: options.root,
    packageDir: options.packageDir,
    cwd: options.cwd,
    begin: () => {},
    observe: () => {},
    onRequestStart: (event) => {
      options.meter.onRequestStart(event);
    },
    onRequestBytes: (event) => {
      options.meter.onRequestBytes(event);
    },
    onRequestEnd: (event) => {
      options.meter.onRequestEnd(event);
    },
  });
}

/** Returns true iff child exited cleanly with complete meter coverage. */
function _isCleanControlExecution(
  child: Readonly<SpawnedArmControlResult>,
  coverage: string,
): boolean {
  return (
    child.exitCode === 0 &&
    child.signal === null &&
    !child.timedOut &&
    !child.stdoutExceeded &&
    coverage === "complete"
  );
}

/** Narrows a Node child exit signal to an allowlisted meter signal. */
function _toMeterSignal(
  signal: NodeJS.Signals | null,
): ProcessExitInfo["signal"] {
  return isWorkerExitSignal(signal) ? signal : null;
}

/** Reconciles meter telemetry, route log, edited file, and recall outcome. */
async function _evaluateArmControlOutcome(
  options: Readonly<EvaluateArmControlOutcomeOptions>,
): Promise<ArmControlOutcome> {
  options.child.stdoutLines.forEach((line) => {
    options.meter.event(line);
  });
  options.meter.recordProcessExit({
    exitCode: options.child.exitCode,
    signal: _toMeterSignal(options.child.signal),
    supervisorTimeout: options.child.timedOut,
    nativeTimeout: false,
    stopConfirmed: !options.child.timedOut && !options.child.stdoutExceeded,
  });
  const execution = options.meter.finish();
  const [noteAfter, sessionOnDisk, localRoutesOnly] = await Promise.all([
    readFile(join(options.cwd, CONTROL_NOTE_FILE), "utf8"),
    hasNonEmptySessionJsonl(join(options.homeDir, "agent", "sessions")),
    readAndVerifyProbeRoutes(options.probeDir),
  ]);
  const clean = _isCleanControlExecution(options.child, execution.coverage);
  const fileEdited =
    clean &&
    noteAfter.includes(CONTROL_NOTE_EXPECTED) &&
    !noteAfter.includes("STATUS=PENDING");
  return {
    editEvents:
      fileEdited && execution.editEvents.status === "observed"
        ? execution.editEvents.value
        : 0,
    callStarts:
      fileEdited && execution.callStarts.status === "observed"
        ? execution.callStarts.value
        : 0,
    recallVerified:
      clean &&
      options.arm === "magpie-legacy" &&
      sessionOnDisk &&
      didObserveSuccessfulVccRecall(options.child.stdoutLines),
    sessionOnDisk,
    localRoutesOnly,
  };
}

/** Creates a fresh private disposable workspace seeded with `note.txt`. */
async function _createDisposableControlWorkspace(arm: Arm): Promise<{
  probeDir: string;
  homeDir: string;
  cwd: string;
  packageDir: string;
}> {
  const probeDir = await realpath(
    await mkdtemp(join(tmpdir(), `magpie-l2-${arm}-`)),
  );
  const homeDir = join(probeDir, "home");
  const cwd = join(probeDir, "app");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await writeFile(join(cwd, CONTROL_NOTE_FILE), CONTROL_NOTE_INITIAL, {
    flag: "wx",
    mode: 0o600,
  });
  return {
    probeDir,
    homeDir,
    cwd,
    packageDir: join(homeDir, "launch", "package"),
  };
}

/** Evaluates one arm's disposable edit/tool/recall run against local relay. */
async function _runDisposableArmControl(
  options: Readonly<DisposableArmControlOptions>,
): Promise<ArmControlOutcome> {
  const workspace = await _createDisposableControlWorkspace(options.arm);
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  try {
    const meter = createMeter(options.arm, {
      packageDir: workspace.packageDir,
      cwd: workspace.cwd,
    });
    relay = await _startL2ControlRelay({
      upstream: options.upstream,
      arm: options.arm,
      root: options.root,
      packageDir: workspace.packageDir,
      cwd: workspace.cwd,
      meter,
    });
    const child = await spawnArmControlChild({
      ...options,
      probeDir: workspace.probeDir,
      homeDir: workspace.homeDir,
      cwd: workspace.cwd,
      relayUrl: relay.url!,
    });
    await relay.drain();
    return await _evaluateArmControlOutcome({
      arm: options.arm,
      probeDir: workspace.probeDir,
      cwd: workspace.cwd,
      homeDir: workspace.homeDir,
      child,
      meter,
    });
  } finally {
    await relay?.close();
    await rm(workspace.probeDir, { recursive: true, force: true });
  }
}

/** Assembles `L2ControlVerification` from arm outcomes and model metadata. */
function _buildL2ControlVerification(
  bare: Readonly<ArmControlOutcome>,
  legacy: Readonly<ArmControlOutcome>,
  metadata: Readonly<LoadedModelMetadata>,
): L2ControlVerification {
  return {
    modelDigest: metadata.modelDigest,
    activeContext: metadata.activeContext,
    localRoutesOnly: bare.localRoutesOnly && legacy.localRoutesOnly,
    bareEditToolCall: {
      editEvents: bare.editEvents,
      callStarts: bare.callStarts,
    },
    legacyEditToolCall: {
      editEvents: legacy.editEvents,
      callStarts: legacy.callStarts,
    },
    legacyRecallVerified: legacy.recallVerified,
    legacySessionOnDisk: legacy.sessionOnDisk,
  };
}

/**
 * Runs disposable live L2 controls (excluded from scored rows): pre-checks
 * `/api/tags`, runs edit/tool/recall probes over local-only routes, and
 * verifies `/api/ps` model digest and active context after probing.
 *
 * @param options Optional repo root, upstream URL, PATH, and resource limits.
 * @returns Observed `L2ControlVerification` for `calibrate()`.
 */
export async function runLiveL2Controls(
  options: Readonly<RunLiveL2ControlsOptions> = {},
): Promise<L2ControlVerification> {
  const root = await realpath(options.root ?? DEFAULT_REPO_ROOT);
  const upstream = options.upstream ?? DEFAULT_UPSTREAM;
  const shared = {
    root,
    upstream,
    path: options.path,
    timeoutMs: options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
    maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
  };
  await getLocalUpstreamFromUrl(upstream);
  await assertExpectedModelPrecheck({
    upstream,
    expectedModelDigest: options.expectedModelDigest,
    expectedActiveContext: options.expectedActiveContext,
  });
  const bare = await _runDisposableArmControl({
    ...shared,
    arm: "bare-pi",
    prompt: BARE_EDIT_PROMPT,
  });
  const legacy = await _runDisposableArmControl({
    ...shared,
    arm: "magpie-legacy",
    prompt: LEGACY_EDIT_AND_RECALL_PROMPT,
  });
  const metadata = await assertExpectedLoadedModel({
    upstream,
    expectedModelDigest: options.expectedModelDigest,
    expectedActiveContext: options.expectedActiveContext,
  });
  return _buildL2ControlVerification(bare, legacy, metadata);
}
