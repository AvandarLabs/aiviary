#!/usr/bin/env node
import { runInnerChecker } from "../../../../scripts/magpie-eval/innerGrade/innerGrade.ts";

const result = await runInnerChecker({
  argv: process.argv.slice(2),
  env: {
    SMEVALS_RUN_DIR: process.env.SMEVALS_RUN_DIR,
    SMEVALS_TASK: process.env.SMEVALS_TASK,
    SMEVALS_TASK_FIXTURE: process.env.SMEVALS_TASK_FIXTURE,
    MAGPIE_INNER_GRADER_IMAGE: process.env.MAGPIE_INNER_GRADER_IMAGE,
    MAGPIE_STAGED_NODE: process.env.MAGPIE_STAGED_NODE,
  },
});
process.stdout.write(`${JSON.stringify(result.payload)}\n`);
process.exitCode = result.exitCode;
