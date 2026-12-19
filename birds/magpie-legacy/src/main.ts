#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBird } from "@avandar/aiviary-core";
import { MAGPIE_LEGACY_BRAND } from "./brand.ts";
import {
  checkMagpieModel,
  MAGPIE_MODEL,
  writeMagpieModelsConfig,
} from "./model/MagpieModelHelpers/MagpieModelHelpers.ts";

/**
 * `magpie-legacy`: frozen M1 isolated local-model pi harness baseline.
 *
 * Snapshotted from isolated `birds/magpie` at commit
 * `6d53a52441eaafd565f6f7297b23d3a5fb84f06d`. Keeps the exact M1 `SYSTEM.md`
 * addendum and pinned guard bytes while remaining independent of `magpie`.
 */
const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
) as { version: string };

process.exitCode = await runBird(
  {
    brand: MAGPIE_LEGACY_BRAND,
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
      checkModel: checkMagpieModel,
    },
  },
  process.argv.slice(2),
);
