#!/usr/bin/env node
import { runInnerChecker } from "../../../../scripts/magpie-eval/innerGrade/innerGrade.ts";

const abortController = new AbortController();
function _onTerminateSignal() {
  abortController.abort();
}
process.once("SIGTERM", _onTerminateSignal);
process.once("SIGINT", _onTerminateSignal);

try {
  const result = await runInnerChecker({
    argv: process.argv.slice(2),
    env: {
      SMEVALS_RUN_DIR: process.env.SMEVALS_RUN_DIR,
      SMEVALS_TASK: process.env.SMEVALS_TASK,
      SMEVALS_TASK_FIXTURE: process.env.SMEVALS_TASK_FIXTURE,
      MAGPIE_INNER_GRADER_IMAGE: process.env.MAGPIE_INNER_GRADER_IMAGE,
      MAGPIE_STAGED_NODE: process.env.MAGPIE_STAGED_NODE,
      MAGPIE_INNER_GRADER_CONTAINERS_FILE:
        process.env.MAGPIE_INNER_GRADER_CONTAINERS_FILE,
      MAGPIE_INNER_GRADER_STAGING_DIRS_FILE:
        process.env.MAGPIE_INNER_GRADER_STAGING_DIRS_FILE,
      MAGPIE_INNER_GRADER_STAGING_ROOT:
        process.env.MAGPIE_INNER_GRADER_STAGING_ROOT,
    },
    signal: abortController.signal,
  });
  process.stdout.write(`${JSON.stringify(result.payload)}\n`);
  process.exitCode = result.exitCode;
} finally {
  process.off("SIGTERM", _onTerminateSignal);
  process.off("SIGINT", _onTerminateSignal);
}
