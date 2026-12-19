#!/usr/bin/env node
import { runInnerRunner } from "../../../../scripts/magpie-eval/inner/inner.ts";

process.exitCode = await runInnerRunner("magpie-legacy");
