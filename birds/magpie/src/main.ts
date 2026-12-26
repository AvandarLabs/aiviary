#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Output, runBird } from "@avandar/aiviary-core";
import { MAGPIE_BRAND } from "./brand.ts";
import {
  MAGPIE_BUILD_FLAG,
  isBuildInvocation,
} from "./delivery/invocationHelpers.ts";
import {
  checkMagpieModel,
  writeMagpieModelsConfig,
} from "./model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { MAGPIE_MODEL } from "./model/prescription/prescription.ts";
import {
  MAGPIE_PLAN_FLAG,
  isPlanningInvocation,
  isPlanningRpcChildArgv,
} from "./planning/invocationHelpers.ts";
import type { RunPlanningOptions } from "./planning/runPlanning/runPlanning.types.ts";

/**
 * `magpie`: Magpie, an isolated local-model pi harness.
 *
 * Everything that makes Magpie different from other birds lives in this
 * package: `src/brand.ts`, `SYSTEM.md`, `extensions/magpieModelLock.ts`, and
 * its pinned guards and compactor. `@avandar/aiviary-core` launches pi inside
 * a fresh private view without reading or merging persistent configuration.
 */
const entryPath = fileURLToPath(import.meta.url);
const packageDir = join(dirname(entryPath), "..");
const { version } = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
) as { version: string };
const rawArgv = process.argv.slice(2);

/** Passes `MAGPIE_HOME` through safely so workflows reject `..` and NUL. */
function _buildWorkflowHomeArg(
  options: Readonly<{
    env: Readonly<Record<string, string | undefined>>;
    cwd: string;
  }>,
): string | undefined {
  const { env, cwd } = options;
  const rawHome = env["MAGPIE_HOME"];
  if (rawHome === undefined || rawHome === "") {
    return undefined;
  }
  if (rawHome.includes("\0") || rawHome.split(/[/\\]/).includes("..")) {
    return rawHome;
  }
  return resolve(cwd, rawHome);
}

/**
 * Runs a workflow with a signal that aborts when a person or system stops it.
 */
async function _runWithSignals(
  run: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  const controller = new AbortController();
  const onSignal = (): void => {
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  try {
    return await run(controller.signal);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
  }
}

/** Creates the options that planning and building share. */
function _createWorkflowOptions(
  options: Readonly<{ flag: string; signal: AbortSignal }>,
): RunPlanningOptions {
  const cwd = process.cwd();
  return {
    argv: rawArgv[0] === options.flag ? rawArgv.slice(1) : rawArgv,
    entry: entryPath,
    cwd,
    home: _buildWorkflowHomeArg({ env: process.env, cwd }),
    env: process.env,
    version,
    signal: options.signal,
  };
}

if (isPlanningInvocation(rawArgv)) {
  process.exitCode = await _runWithSignals(async (signal) => {
    const { runPlanning } =
      await import("./planning/runPlanning/runPlanning.ts");
    return runPlanning(
      _createWorkflowOptions({ flag: MAGPIE_PLAN_FLAG, signal }),
    );
  });
} else if (isBuildInvocation(rawArgv)) {
  process.exitCode = await _runWithSignals(async (signal) => {
    const { runDelivery } =
      await import("./delivery/runDelivery/runDelivery.ts");
    return runDelivery(
      _createWorkflowOptions({ flag: MAGPIE_BUILD_FLAG, signal }),
    );
  });
} else {
  const checkModelDependencies = {
    now: Date.now,
    availableMemory: () => {
      return process.availableMemory();
    },
    onProgress: Output.progress,
    onWarning: Output.warning,
  };

  const extensionPaths = isPlanningRpcChildArgv(rawArgv)
    ? [
        join(packageDir, "extensions", "magpieModelLock.ts"),
        fileURLToPath(import.meta.resolve("@sting8k/pi-vcc")),
      ]
    : [
        join(packageDir, "extensions", "magpieModelLock.ts"),
        join(packageDir, "vendor", "read-dir-redirect.ts"),
        fileURLToPath(import.meta.resolve("@sting8k/pi-vcc")),
      ];

  process.exitCode = await runBird(
    {
      brand: MAGPIE_BRAND,
      packageDir,
      version,
      extensionPaths,
      lockedModel: {
        provider: MAGPIE_MODEL.provider,
        id: MAGPIE_MODEL.id,
      },
      isolation: {
        writeModels: writeMagpieModelsConfig,
        checkModel: () => {
          return checkMagpieModel(fetch, checkModelDependencies);
        },
      },
    },
    rawArgv,
  );
}
