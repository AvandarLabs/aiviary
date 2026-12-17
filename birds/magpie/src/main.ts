#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseBirdRequest,
  resolveBirdHome,
  runBird,
} from "@avandar/aiviary-core";
import { MAGPIE_BRAND } from "./brand.ts";
import {
  checkMagpieModel,
  MAGPIE_MODEL,
  writeMagpieModelsConfig,
} from "./model/MagpieModelHelpers/MagpieModelHelpers.ts";

/**
 * `magpie`: Magpie, a pi harness of its own.
 *
 * Everything that makes Magpie different from other birds lives in
 * this package: `src/brand.ts` (how it looks), `SYSTEM.md` (how it works),
 * `extensions/` (what it enforces), and `skills/` and `prompts/` when it has
 * any. The launcher in `@avandar/aiviary-core` hands them to pi.
 */
const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
) as { version: string };

const bird = {
  brand: MAGPIE_BRAND,
  packageDir,
  version,
  extensionPaths: [
    join(packageDir, "vendor/read-dir-redirect.ts"),
    join(packageDir, "vendor/repetition-loop-abort.ts"),
    fileURLToPath(import.meta.resolve("@sting8k/pi-vcc")),
  ],
  lockedModel: {
    provider: MAGPIE_MODEL.provider,
    id: MAGPIE_MODEL.id,
  },
};
const args = process.argv.slice(2);
const request = parseBirdRequest(args, bird.lockedModel);

if (request === "help" || request === "version" || request === "model-flag") {
  process.exitCode = await runBird(bird, args);
} else {
  const magpieHome = resolveBirdHome({
    name: MAGPIE_BRAND.name,
    env: process.env,
  });
  const isModelConfigWritten = await (async (): Promise<boolean> => {
    try {
      await writeMagpieModelsConfig(join(magpieHome, "agent"));
      return true;
    } catch (error: unknown) {
      const detail = error instanceof Error ? `: ${error.message}` : "";
      console.error(`❌ magpie: could not write models.json${detail}`);
      console.error("  ⚠️ Check MAGPIE_HOME and its models.json, then retry.");
      process.exitCode = 1;
      return false;
    }
  })();

  if (isModelConfigWritten) {
    if (request === "pi-help") {
      process.exitCode = await runBird(bird, args);
    } else {
      const readiness = await checkMagpieModel();
      if (!readiness.available) {
        console.error(`❌ magpie: ${readiness.message}`);
        console.error(`  ⚠️ ${readiness.fix}`);
        process.exitCode = 1;
      } else {
        // Skills must come from the harness or an explicit --skill argument.
        process.exitCode = await runBird(bird, ["--no-skills", ...args]);
      }
    }
  }
}
