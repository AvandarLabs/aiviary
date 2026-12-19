#!/usr/bin/env node
import { Output } from "@avandar/aiviary-core";
import { BARE_PI_HOME_ENV_VAR, EVAL_HOME_DIR, runBarePi } from "./barePi.ts";

/**
 * Evaluation-only entry point for arm A (`bare-pi`).
 *
 * Accepts zero arguments, validates the optional `MAGPIE_EVAL_HOME` override
 * (defaulting to `/run/m2/home`), ignores all other ambient environment
 * controls, and launches the verified pinned pi engine without bird setup.
 */
const rawHome = process.env[BARE_PI_HOME_ENV_VAR];
if (rawHome === "") {
  Output.error({
    command: "bare-pi",
    message: `${BARE_PI_HOME_ENV_VAR} must not be empty when set.`,
    fix: `Unset ${BARE_PI_HOME_ENV_VAR} to use ${EVAL_HOME_DIR}, or pass an empty absolute path.`,
  });
  process.exitCode = 1;
} else {
  const home = rawHome ?? EVAL_HOME_DIR;
  process.exitCode = await runBarePi(process.argv.slice(2), {
    home,
    cwd: process.cwd(),
    isStdinTty: process.stdin.isTTY === true,
    stdinStream: process.stdin,
  });
}
