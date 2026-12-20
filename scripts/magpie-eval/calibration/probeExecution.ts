import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildArmArgv } from "../barePi/barePi.ts";
import { buildCalibrationChildArgv } from "../evidence/schemas.ts";
import type { ArgvToken, CalibrationProbeLabel } from "../evidence/schemas.ts";
import { createMeter, measureInitial } from "../meter/meter.ts";
import { startRelay } from "../relay/relay.ts";
import {
  LEGACY_MANIFEST_SLICE_SCHEMA,
  readJsonNoFollow,
} from "./calibrationTypes.ts";
import type {
  CalibrationManifest,
  CalibrationProbeObservation,
  CalibrationProbeRunner,
  CalibrationStepSpec,
  DefaultCalibrationProbeExecutor,
  DefaultProbeExecResult,
  UnmodifiedLegacyProbeSpec,
} from "./calibrationTypes.ts";
import {
  assertIntermediateProbeShape,
  assertNeutralPromptSha256,
} from "./probeValidate.ts";
import { spawnDefaultCalibrationProbe } from "./probeSpawn.ts";
import type { LocalProbeWorkspace } from "./probeSpawn.ts";

type RunOneDefaultProbeOptions = {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  legacyBrandJson: string;
  seriesRoot?: string;
  execProbe?: DefaultCalibrationProbeExecutor;
};

/** Handle for the default calibration probe runner and workspace cleanup. */
export type DefaultProbeRunnerHandle = {
  runProbe: CalibrationProbeRunner;
  dispose: () => Promise<void>;
};

/** Returns a probe-specific initial wire validator for steps 1-6. */
function _buildProbeRelayValidator(options: {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  manifest: Readonly<CalibrationManifest>;
  packageDir?: string;
  cwd?: string;
}): ((request: unknown) => void) | undefined {
  const { probe, manifest, packageDir, cwd } = options;
  if (
    probe.label === "bare" ||
    probe.label === "addendum" ||
    probe.label === "unmodified-legacy"
  ) {
    return undefined;
  }
  return (request) => {
    const raw = Buffer.from(JSON.stringify(request), "utf8");
    assertNeutralPromptSha256(raw, manifest.neutralInputSha256, probe.label);
    assertIntermediateProbeShape(
      probe.label,
      measureInitial(raw, { arm: probe.arm, packageDir, cwd }),
    );
  };
}

/** Starts a calibration probe relay wired to `meter` and body capture. */
function _startCalibrationRelay(options: {
  probe: Readonly<CalibrationStepSpec | UnmodifiedLegacyProbeSpec>;
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  packageDir?: string;
  cwd?: string;
  meter: ReturnType<typeof createMeter>;
  onCapturedBody: (body: Uint8Array) => void;
}): ReturnType<typeof startRelay> {
  const { probe, manifest, root, upstream, packageDir, cwd, meter } = options;
  return startRelay({
    upstream,
    arm: probe.arm,
    root,
    packageDir,
    cwd,
    validateInitialRequest: _buildProbeRelayValidator({
      probe,
      manifest,
      packageDir,
      cwd,
    }),
    begin: (body) => {
      options.onCapturedBody(Buffer.from(body));
    },
    observe: () => {},
    onRequestStart: (event) => {
      meter.onRequestStart(event);
    },
    onRequestBytes: (event) => {
      meter.onRequestBytes(event);
    },
    onRequestEnd: (event) => {
      meter.onRequestEnd(event);
    },
  });
}

/** Finalizes meter state for one default probe and returns its observation. */
function _buildDefaultProbeObservation(options: {
  label: CalibrationProbeLabel | "unmodified-legacy";
  meter: ReturnType<typeof createMeter>;
  execResult: Readonly<DefaultProbeExecResult>;
  capturedBody: Uint8Array | undefined;
}): CalibrationProbeObservation {
  const { label, meter, execResult, capturedBody } = options;
  execResult.stdoutLines.forEach((line) => {
    meter.event(line);
  });
  meter.recordProcessExit({
    exitCode: execResult.exitCode,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    stopConfirmed: true,
  });
  const execution = meter.finish();
  if (capturedBody === undefined) {
    throw new Error(`Calibration probe ${label} sent no chat request.`);
  }
  return {
    label,
    body: capturedBody,
    firstPromptTokens: execution.firstPromptTokens,
    packageDir: execResult.packageDir,
    cwd: execResult.cwd,
  };
}

/** Wipes and recreates fresh `home`/`app` subdirs inside `seriesRoot`. */
async function _prepareFreshProbeWorkspace(
  seriesRoot: string,
): Promise<LocalProbeWorkspace> {
  const homeDir = join(seriesRoot, "home");
  const cwd = join(seriesRoot, "app");
  await Promise.all([
    rm(homeDir, { recursive: true, force: true }),
    rm(cwd, { recursive: true, force: true }),
    rm(join(seriesRoot, "observe.jsonl"), { force: true }),
  ]);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  return {
    probeDir: seriesRoot,
    homeDir,
    cwd,
    packageDir: join(homeDir, "launch", "package"),
  };
}

/** Dispatches either a custom test executor or the real probe spawner. */
function _executeProbeAgainstRelay(
  options: Readonly<RunOneDefaultProbeOptions>,
  workspace: Readonly<LocalProbeWorkspace> | undefined,
  relayUrl: URL,
): Promise<DefaultProbeExecResult> {
  if (options.execProbe !== undefined) {
    return options.execProbe({
      probe: options.probe,
      relayUrl,
      neutralInput: options.manifest.neutralInput,
      root: options.root,
    });
  }
  return spawnDefaultCalibrationProbe({
    probe: options.probe,
    workspace: workspace!,
    relayUrl,
    neutralInput: options.manifest.neutralInput,
    root: options.root,
    legacyBrandJson: options.legacyBrandJson,
    legacyVersion: options.manifest.legacyVersion,
  });
}

/** Tears down relay and clears per-probe state inside the series root. */
async function _closeDefaultProbeResources(
  relay: Awaited<ReturnType<typeof startRelay>> | undefined,
  workspace: Readonly<LocalProbeWorkspace> | undefined,
): Promise<void> {
  if (relay !== undefined) {
    await relay.close();
  }
  if (workspace !== undefined) {
    await Promise.all([
      rm(workspace.homeDir, { recursive: true, force: true }),
      rm(workspace.cwd, { recursive: true, force: true }),
      rm(join(workspace.probeDir, "observe.jsonl"), { force: true }),
    ]);
  }
}

/** Runs one probe in a fresh workspace/relay and returns its observation. */
async function _runOneDefaultProbe(
  options: Readonly<RunOneDefaultProbeOptions>,
): Promise<CalibrationProbeObservation> {
  const { probe, manifest, root, upstream, execProbe, seriesRoot } = options;
  let workspace: LocalProbeWorkspace | undefined;
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  try {
    workspace =
      execProbe === undefined && seriesRoot !== undefined
        ? await _prepareFreshProbeWorkspace(seriesRoot)
        : undefined;
    const meter = createMeter(probe.arm, {
      packageDir: workspace?.packageDir,
      cwd: workspace?.cwd,
    });
    let capturedBody: Uint8Array | undefined;
    relay = await _startCalibrationRelay({
      probe,
      manifest,
      root,
      upstream,
      packageDir: workspace?.packageDir,
      cwd: workspace?.cwd,
      meter,
      onCapturedBody: (body) => {
        capturedBody ??= body;
      },
    });
    const execResult = await _executeProbeAgainstRelay(
      options,
      workspace,
      relay.url!,
    );
    await relay.drain();
    return _buildDefaultProbeObservation({
      label: probe.label,
      meter,
      execResult,
      capturedBody,
    });
  } finally {
    await _closeDefaultProbeResources(relay, workspace);
  }
}

/** Creates the default probe runner wired to `startRelay` and `createMeter`. */
export async function createDefaultProbeRunner(options: {
  manifest: Readonly<CalibrationManifest>;
  root: string;
  upstream: URL;
  execProbe?: DefaultCalibrationProbeExecutor;
}): Promise<DefaultProbeRunnerHandle> {
  const realRoot = await realpath(options.root);
  const legacySlice = await readJsonNoFollow(
    join(realRoot, "birds", "magpie-legacy", "baseline.v1.json"),
    LEGACY_MANIFEST_SLICE_SCHEMA,
    "birds/magpie-legacy/baseline.v1.json",
  );
  const legacyBrandJson = legacySlice.controlledEnv["AIVIARY_BRAND"] ?? "";
  const seriesRoot =
    options.execProbe === undefined
      ? await realpath(await mkdtemp(join(tmpdir(), "magpie-cal-probe-")))
      : undefined;
  return {
    runProbe: (probe) => {
      return _runOneDefaultProbe({
        probe,
        manifest: options.manifest,
        root: realRoot,
        upstream: options.upstream,
        legacyBrandJson,
        seriesRoot,
        execProbe: options.execProbe,
      });
    },
    dispose: async () => {
      if (seriesRoot !== undefined) {
        await rm(seriesRoot, { recursive: true, force: true });
      }
    },
  };
}

/** Runs the 8 cumulative calibration steps plus separate unmodified B probe. */
export async function collectCalibrationObservations(
  manifest: Readonly<CalibrationManifest>,
  runProbe: CalibrationProbeRunner,
): Promise<{
  stepObservations: CalibrationProbeObservation[];
  unmodifiedLegacy: CalibrationProbeObservation;
}> {
  const stepObservations: CalibrationProbeObservation[] = [];
  for (const stepSpec of manifest.steps) {
    stepObservations.push(await runProbe(stepSpec));
  }
  const unmodifiedLegacy = await runProbe({
    label: "unmodified-legacy",
    arm: "magpie-legacy",
    wrapperArgv: buildArmArgv("magpie-legacy") as ArgvToken[],
    childArgv: buildCalibrationChildArgv("addendum"),
  });
  return { stepObservations, unmodifiedLegacy };
}
