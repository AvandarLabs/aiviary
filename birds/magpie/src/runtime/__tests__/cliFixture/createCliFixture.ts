import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CliFixture,
  CreateCliFixtureOptions,
  FixtureRuntime,
  FixtureWorkspace,
  MutableServerState,
} from "./cliFixture.types.ts";
import { buildPreloadScriptSource } from "./cliFixturePreloadHelpers.ts";
import {
  executeCliRun,
  verifySinkControl,
} from "./cliFixtureProcessHelpers.ts";
import {
  closeServer,
  createInitialServerState,
  resetServerState,
  startOllamaServer,
  startSinkServer,
} from "./cliFixtureServerHelpers.ts";

type CreateRuntimeOptions = {
  workspace: Readonly<FixtureWorkspace>;
  options: Readonly<CreateCliFixtureOptions>;
  ollamaPort: number;
  sinkPort: number;
  sinkUrl: string;
  state: MutableServerState;
  sinkCounter: { count: number };
};

/** Prepares the disposable directories and preload script for a fixture. */
async function _createFixtureWorkspace(): Promise<FixtureWorkspace> {
  const root = await mkdtemp(join(tmpdir(), "magpie-cli-fixture-"));
  try {
    const project = join(root, "project");
    const home = join(root, "home");
    const birdHome = join(home, ".magpie");
    const preloadPath = join(root, "cli-preload.mjs");
    await Promise.all([
      mkdir(project, { recursive: true }),
      mkdir(home, { recursive: true }),
      writeFile(preloadPath, buildPreloadScriptSource(), "utf8"),
    ]);
    return {
      root,
      project,
      home,
      birdHome,
      preloadHref: pathToFileURL(preloadPath).href,
    };
  } catch (error: unknown) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** Assembles the internal `FixtureRuntime` state for one fixture instance. */
function _createFixtureRuntime(
  params: Readonly<CreateRuntimeOptions>,
): FixtureRuntime {
  let runCounter = 0;
  return {
    ...params.workspace,
    defaultInitialResident: params.options.initialResident ?? "warm",
    defaultHandlers: params.options.handlers ?? {},
    ollamaPort: params.ollamaPort,
    sinkPort: params.sinkPort,
    sinkUrl: params.sinkUrl,
    state: params.state,
    getSinkHits: () => {
      return params.sinkCounter.count;
    },
    resetSinkHits: () => {
      params.sinkCounter.count = 0;
    },
    nextRunId: () => {
      runCounter += 1;
      return runCounter;
    },
  };
}

/** Assembles the public `CliFixture` handle from its bound runtime state. */
function _buildCliFixtureHandle(
  options: Readonly<{
    runtime: Readonly<FixtureRuntime>;
    ollamaServer: Server;
    sinkServer: Server;
  }>,
): CliFixture {
  const { runtime, ollamaServer, sinkServer } = options;
  const reset = (initialResident?: "warm" | "cold"): void => {
    runtime.resetSinkHits();
    resetServerState({
      state: runtime.state,
      initialResident: initialResident ?? runtime.defaultInitialResident,
      handlers: runtime.defaultHandlers,
    });
  };
  return {
    root: runtime.root,
    project: runtime.project,
    home: runtime.home,
    birdHome: runtime.birdHome,
    ollamaPort: runtime.ollamaPort,
    sinkPort: runtime.sinkPort,
    sinkUrl: runtime.sinkUrl,
    runCli: (runOptions) => {
      return executeCliRun({ runtime, runOptions });
    },
    verifySinkReachable: () => {
      return verifySinkControl({
        runtime,
        resetFixture: () => {
          reset();
        },
      });
    },
    reset,
    close: async () => {
      await Promise.all([closeServer(ollamaServer), closeServer(sinkServer)]);
      await rm(runtime.root, { recursive: true, force: true });
    },
  };
}

/**
 * Creates a disposable Magpie-only real-CLI fixture with a loopback fake
 * Ollama server, an independent redirect sink server, and a socket-remapping
 * Node preload.
 */
export async function createCliFixture(
  options: Readonly<CreateCliFixtureOptions> = {},
): Promise<CliFixture> {
  const workspace = await _createFixtureWorkspace();
  const sinkCounter = { count: 0 };
  let sinkServer: Server | undefined;
  let ollamaServer: Server | undefined;
  try {
    const sink = await startSinkServer(() => {
      sinkCounter.count += 1;
    });
    sinkServer = sink.server;
    const state = createInitialServerState(options);
    const ollama = await startOllamaServer({ state, sinkUrl: sink.url });
    ollamaServer = ollama.server;
    const runtime = _createFixtureRuntime({
      workspace,
      options,
      ollamaPort: ollama.port,
      sinkPort: sink.port,
      sinkUrl: sink.url,
      state,
      sinkCounter,
    });
    return _buildCliFixtureHandle({
      runtime,
      ollamaServer: ollama.server,
      sinkServer: sink.server,
    });
  } catch (error: unknown) {
    await Promise.all([
      ollamaServer ? closeServer(ollamaServer) : Promise.resolve(),
      sinkServer ? closeServer(sinkServer) : Promise.resolve(),
    ]);
    await rm(workspace.root, { recursive: true, force: true });
    throw error;
  }
}
