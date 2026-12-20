import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { createHostileFixture, writeFileEnsure } from "./hostileFixture.ts";
import {
  assertCleanProbe,
  runSessionMatrixCases,
} from "./probeSessionCases.ts";
import type { ProbeLauncher } from "./probeSessionCases.ts";
import type {
  HostileFixture,
  Probe,
  ProbeLaunchOptions,
} from "./probeTypes.ts";

const PI_CLI_SUFFIX = join("dist", "bundle", "cli.js");

type ExplicitInputFiles = {
  skillPath: string;
  templatePath: string;
  themePath: string;
};

/**
 * Asserts wrapper-targeted signal delivery, expected per-driver termination
 * evidence (RPC vs PTY), and clean isolation probe invariants.
 *
 * @param options Probe report, driver kind (`"rpc"` or `"pty"`), and signal.
 */
export function assertSignalledProbe(
  options: Readonly<{
    probe: Readonly<Probe>;
    driver: "rpc" | "pty";
    signal: NodeJS.Signals;
  }>,
): void {
  const { probe } = options;
  assert.ok(probe.childArgv.length > 0, "expected signalled run to spawn");
  assert.equal(
    probe.signalDelivered,
    true,
    `expected wrapper-targeted ${options.signal} delivery before exit`,
  );
  const expectedCode = 128 + (osConstants.signals[options.signal] ?? 1);
  if (options.driver === "pty") {
    assert.equal(
      probe.exitCode,
      expectedCode,
      `expected PTY exit ${expectedCode}, got ${String(probe.exitCode)}`,
    );
    assert.equal(
      probe.signal,
      null,
      `expected PTY null signal, got ${String(probe.signal)}`,
    );
  } else {
    const matchedRpc =
      probe.exitCode === expectedCode || probe.signal === options.signal;
    assert.equal(
      matchedRpc,
      true,
      `expected RPC exit ${expectedCode} or signal ${options.signal}, got code=${String(probe.exitCode)} signal=${String(probe.signal)}`,
    );
  }
  assertCleanProbe(probe, false);
}

/** Asserts no leftover `launch*` directory remains under `birdHome`. */
async function _assertNoLaunchLeftover(birdHome: string): Promise<void> {
  const entries = await readdir(birdHome).catch((): string[] => {
    return [];
  });
  const leftovers = entries.filter((name) => {
    return name === "launch" || name.startsWith("launch-");
  });
  assert.deepEqual(leftovers, [], `leftover launch dirs in ${birdHome}`);
}

/** Exercises unavailable model, denied flag, and signalled launches. */
async function _runFailureAndSignalCases(
  launch: ProbeLauncher,
  base: Readonly<Omit<ProbeLaunchOptions, "args">>,
  birdHome: string,
): Promise<void> {
  const failedModel = await launch({
    ...base,
    args: ["--mode", "json", "--print"],
    input: "hi\n",
    fakeModelAvailable: false,
  });
  assert.equal(failedModel.exitCode, 1);
  assertCleanProbe(failedModel, false);
  await _assertNoLaunchLeftover(birdHome);

  const deniedFlag = await launch({
    ...base,
    args: ["--agent-dir", join(base.home ?? "", ".pi", "agent")],
  });
  assert.equal(deniedFlag.exitCode, 1);
  assertCleanProbe(deniedFlag, false);
  await _assertNoLaunchLeftover(birdHome);

  const signalled = await launch({
    ...base,
    args: ["--mode", "rpc", "--no-session"],
    signal: "SIGTERM",
    signalWhenChildReady: true,
    signalAfterMs: 150,
    signalReadyChildSuffix: PI_CLI_SUFFIX,
  });
  assertSignalledProbe({
    probe: signalled,
    driver: "rpc",
    signal: "SIGTERM",
  });
  await _assertNoLaunchLeftover(birdHome);
}

/** Exercises PTY TUI, unavailable model, denied flag, and signalled runs. */
async function _runLifecycleMatrixCases(
  launch: ProbeLauncher,
  base: Readonly<Omit<ProbeLaunchOptions, "args">>,
  birdHome: string,
): Promise<void> {
  const tui = await launch({
    ...base,
    args: ["--no-session"],
    pty: true,
    signal: "SIGTERM",
    signalWhenChildReady: true,
    signalAfterMs: 300,
    signalReadyChildSuffix: PI_CLI_SUFFIX,
    timeoutMs: 15000,
  });
  assertSignalledProbe({ probe: tui, driver: "pty", signal: "SIGTERM" });
  await _assertNoLaunchLeftover(birdHome);
  await _runFailureAndSignalCases(launch, base, birdHome);
}

/** Exercises basic CLI modes (help, version, engine help, and lifecycle). */
async function _runBasicMatrixCases(
  launch: ProbeLauncher,
  entry: string,
  fixture: Readonly<HostileFixture>,
): Promise<void> {
  const base = {
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: fixture.protectedRoots,
    birdHome: fixture.birdHome,
    home: fixture.home,
    fakeOllama: true,
  };
  const help = await launch({ ...base, args: ["--help"] });
  assertCleanProbe(help);
  assert.equal(help.requests.length, 0);

  const version = await launch({ ...base, args: ["--version"] });
  assertCleanProbe(version);
  assert.equal(version.requests.length, 0);

  const piHelp = await launch({ ...base, args: ["--pi-help"] });
  assertCleanProbe(piHelp);
  assert.equal(piHelp.requests.length, 0);
  assert.match(piHelp.stdout, /\.pi-isolated-[0-9a-f]{32}/);
  await _assertNoLaunchLeftover(fixture.birdHome);

  await _runLifecycleMatrixCases(launch, base, fixture.birdHome);
}

/** Seeds explicit skill, template, and theme files under `fixture.root`. */
async function _seedExplicitInputFiles(
  fixture: Readonly<HostileFixture>,
): Promise<ExplicitInputFiles> {
  const explicitDir = join(fixture.root, "explicit");
  const skillPath = join(explicitDir, "my-skill", "SKILL.md");
  const templatePath = join(explicitDir, "tpl.md");
  const themePath = join(explicitDir, "custom-theme.json");
  await Promise.all([
    writeFileEnsure(
      skillPath,
      "---\nname: explicit-only-skill\ndescription: EXPLICIT_MARKER_OK\n---\nBody.\n",
    ),
    writeFileEnsure(templatePath, "Template body."),
    writeFileEnsure(
      themePath,
      JSON.stringify({
        name: "custom-probe",
        appearance: "dark",
        vars: {},
        colors: {},
      }),
    ),
  ]);
  return { skillPath, templatePath, themePath };
}

/** Builds CLI args for the explicit `--approve` local-input probe case. */
function _buildExplicitInputArgs(
  files: Readonly<ExplicitInputFiles>,
): string[] {
  return [
    "--approve",
    "--mode",
    "json",
    "--print",
    "--no-session",
    "--skill",
    files.skillPath,
    "--prompt-template",
    files.templatePath,
    "--theme",
    files.themePath,
    "--use-theme",
    "custom-probe",
    "--",
    "--model",
    "LITERAL_AFTER_DELIM",
  ];
}

/** Exercises explicit local inputs with `--approve` and clean follow-up. */
async function _runExplicitInputCase(
  launch: ProbeLauncher,
  entry: string,
  fixture: Readonly<HostileFixture>,
): Promise<void> {
  const files = await _seedExplicitInputFiles(fixture);
  const base = {
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: fixture.protectedRoots,
    birdHome: fixture.birdHome,
    home: fixture.home,
  };
  const explicit = await launch({
    ...base,
    args: _buildExplicitInputArgs(files),
    input: "",
  });
  assertCleanProbe(explicit);
  assert.ok(explicit.wireText.includes("explicit-only-skill"));
  assert.ok(explicit.wireText.includes("--model"));
  assert.ok(explicit.wireText.includes("LITERAL_AFTER_DELIM"));
  assert.ok(!explicit.wireText.includes(fixture.sentinel));
  assert.ok(
    !explicit.childArgv
      .slice(0, explicit.childArgv.indexOf("--"))
      .includes("--approve"),
  );
  const cleanFollowUp = await launch({
    ...base,
    args: ["--mode", "json", "--print", "--no-session"],
    input: "Hello again.\n",
  });
  assertCleanProbe(cleanFollowUp);
  assert.ok(!cleanFollowUp.wireText.includes("explicit-only-skill"));
  assert.ok(!cleanFollowUp.wireText.includes(fixture.sentinel));
}

/** Runs the full real-CLI isolation matrix with the provided probe launcher. */
export async function runIsolationMatrixWithLauncher(
  launch: ProbeLauncher,
  options: Readonly<{ entry: string; birdName: string; sentinel: string }>,
): Promise<void> {
  const fixture = await createHostileFixture(options);
  try {
    await _runBasicMatrixCases(launch, options.entry, fixture);
    await _runExplicitInputCase(launch, options.entry, fixture);
    await runSessionMatrixCases(launch, options.entry, fixture);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}
