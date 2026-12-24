import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import {
  createVisibleReadTracker,
  verifyFindings,
} from "../citationsHelpers.ts";
import { createFinding, recordStockRead } from "./citationsTestHelpers.ts";

/** Exercises real citation reads within this child's constrained V8 heap. */
async function _verifyWithLimitedHeap(): Promise<void> {
  const cwd = process.argv[2];
  const home = process.argv[3];
  assert(cwd !== undefined && home !== undefined);
  const filePath = join(cwd, "date.ts");
  const prefixBytes = 32 * 1024 * 1024;
  await writeFile(filePath, Buffer.alloc(prefixBytes, 10));
  await appendFile(filePath, "return null\n");
  const scope = await createPlanningScope({ cwd, home, create: true });
  const tracker = createVisibleReadTracker();
  recordStockRead({
    tracker,
    toolCallId: "tail",
    path: "date.ts",
    offset: prefixBytes + 1,
    text: "return null\n",
  });
  await verifyFindings({
    scope,
    reads: tracker.getReads(),
    findings: [createFinding({ path: "date.ts", line: prefixBytes + 1 })],
  });
  await writeFile(filePath, "return null");
  await appendFile(filePath, Buffer.alloc(prefixBytes, 97));
  const changedTracker = createVisibleReadTracker();
  recordStockRead({
    tracker: changedTracker,
    toolCallId: "before-growth",
    path: "date.ts",
    text: "return null\n",
  });
  await assert.rejects(
    verifyFindings({
      scope,
      reads: changedTracker.getReads(),
      findings: [createFinding({ path: "date.ts" })],
    }),
    /changed.*--magpie-plan/i,
  );
  process.stdout.write("verified bounded citations\n");
}

await _verifyWithLimitedHeap();
