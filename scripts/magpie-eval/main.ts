#!/usr/bin/env node
import { Output } from "@avandar/aiviary-core";
import {
  buildEvalHelp,
  parseEvalArgs,
  parseEvalEnv,
  runEval,
} from "./cli/cli.ts";
import type { EvalEnv, EvalRequest } from "./cli/cli.ts";

/**
 * `pnpm magpie-eval`: thin operator entry point for Magpie M2 stage,
 * calibrate, smoke, run, and offline replay commands.
 */
async function _main(): Promise<number> {
  let env: EvalEnv;
  let request: EvalRequest;
  try {
    env = parseEvalEnv(process.env);
    request = parseEvalArgs(process.argv.slice(2));
  } catch (error: unknown) {
    process.stderr.write(buildEvalHelp());
    Output.error({
      command: "pnpm magpie-eval",
      message: error instanceof Error ? error.message : String(error),
      fix: "Run `pnpm magpie-eval --help` for valid commands and options.",
    });
    return 2;
  }
  try {
    return await runEval(request, { env });
  } catch (error: unknown) {
    Output.error({
      command: "pnpm magpie-eval",
      message: error instanceof Error ? error.message : String(error),
      fix: "Check runtime prerequisites and retry.",
    });
    return 1;
  }
}

process.exitCode = await _main();
