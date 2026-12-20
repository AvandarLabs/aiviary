#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Output, runBird } from "@avandar/aiviary-core";
import { MAGPIE_BRAND } from "./brand.ts";
import {
  checkMagpieModel,
  writeMagpieModelsConfig,
} from "./model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { MAGPIE_MODEL } from "./model/prescription/prescription.ts";

/**
 * `magpie`: Magpie, an isolated local-model pi harness.
 *
 * Everything that makes Magpie different from other birds lives in this
 * package: `src/brand.ts`, `SYSTEM.md`, `extensions/magpieModelLock.ts`, and
 * its pinned guards and compactor. `@avandar/aiviary-core` launches pi inside
 * a fresh private view without reading or merging persistent configuration.
 */
const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
) as { version: string };
const checkModelDependencies = {
  now: Date.now,
  availableMemory: () => {
    return process.availableMemory();
  },
  onProgress: Output.progress,
  onWarning: Output.warning,
};

process.exitCode = await runBird(
  {
    brand: MAGPIE_BRAND,
    packageDir,
    version,
    extensionPaths: [
      join(packageDir, "extensions", "magpieModelLock.ts"),
      join(packageDir, "vendor", "read-dir-redirect.ts"),
      join(packageDir, "vendor", "repetition-loop-abort.ts"),
      fileURLToPath(import.meta.resolve("@sting8k/pi-vcc")),
    ],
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
  process.argv.slice(2),
);
