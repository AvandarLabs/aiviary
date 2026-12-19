#!/usr/bin/env node
import { Output } from "@avandar/aiviary-core";
import {
  buildEvalHelp,
  parseEvalArgs,
  parseEvalEnv,
  runEval,
} from "./cli/cli.ts";

/**
 * `pnpm magpie-eval`: thin operator entry point for Magpie M2 stage,
 * calibrate, smoke, run, and offline replay commands.
 */
async function _main(): Promise<number> {
  try {
    const env = parseEvalEnv(process.env);
    const request = parseEvalArgs(process.argv.slice(2));
    return await runEval(request, { env });
  } catch (error: unknown) {
    process.stderr.write(buildEvalHelp());
    Output.error({
      command: "pnpm magpie-eval",
      message: error instanceof Error ? error.message : String(error),
      fix: "Run `pnpm magpie-eval --help` for valid commands and options.",
    });
    return 2;
  }
}

process.exitCode = await _main();
