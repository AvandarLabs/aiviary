import { setTimeout as wait } from "node:timers/promises";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { BuildRecord } from "../records/delivery.types.ts";
import {
  buildResumeCommand,
  createInterruptedRecord,
} from "../report/reportHelpers.ts";
import { assertPlanPins } from "../store/planPinHelpers/planPinHelpers.ts";
import {
  NEW_BUILD_REMEDY,
  readBuild,
  updateBuild,
  type SavedBuild,
} from "../store/storeHelpers/storeHelpers.ts";
import {
  isBuildRunning,
  withWorkspaceBuildLock,
} from "../store/workspaceLockHelpers/workspaceLockHelpers.ts";
import type { FinishedBuild } from "./runDelivery.types.ts";

const _MAX_READ_ATTEMPTS = 5;
const _READ_RETRY_DELAY_MS = 50;

type SavedBuildOptions = { scope: WorkspaceScope; buildId: string };

/** Reads a build that its own process may be saving right now. */
async function _readLiveBuild(
  options: Readonly<SavedBuildOptions & { attempt?: number }>,
): Promise<SavedBuild> {
  const { attempt = 1 } = options;
  try {
    return await readBuild(options);
  } catch (error: unknown) {
    if (attempt === _MAX_READ_ATTEMPTS) {
      throw error;
    }
    await wait(_READ_RETRY_DELAY_MS);
    return _readLiveBuild({ ...options, attempt: attempt + 1 });
  }
}

/** Creates the reported form of a record, which needs the plan's draft. */
async function _createReportedBuild(
  options: Readonly<{ scope: WorkspaceScope; record: BuildRecord }>,
): Promise<FinishedBuild> {
  const { scope, record } = options;
  const { draft } = await assertPlanPins({ scope, build: record });
  return { scope, draft, record };
}

/**
 * Reads a build to show it, without changing anything.
 *
 * A build that is saved as `running` but has no process is shown as stopped.
 */
export async function readBuildToShow(
  options: Readonly<SavedBuildOptions>,
): Promise<FinishedBuild> {
  // Asked first: a build that ends in between has then saved its real state.
  const isRunning = await isBuildRunning(options);
  const { record } = isRunning
    ? await _readLiveBuild(options)
    : await readBuild(options);
  return _createReportedBuild({
    scope: options.scope,
    record:
      record.state === "running" && !isRunning
        ? createInterruptedRecord(record)
        : record,
  });
}

/** Refuses a build that has already ended for good. */
export function assertBuildIsOpen(record: Readonly<BuildRecord>): void {
  const { buildId, state } = record;
  if (state === "closed" || state === "published") {
    throw Object.assign(new Error(`Build ${buildId} is already ${state}.`), {
      fix: `See it with \`${buildResumeCommand(buildId)} --status\`. ${NEW_BUILD_REMEDY}`,
    });
  }
}

/**
 * Ends a stopped or ready build for good and keeps its files.
 *
 * It takes the workspace lock, so a running build is refused. A build whose
 * process is gone can be closed too, and keeps that as the reason it stopped.
 */
export async function closeBuild(
  options: Readonly<SavedBuildOptions>,
): Promise<FinishedBuild> {
  const { scope, buildId } = options;
  return withWorkspaceBuildLock({
    scope,
    buildId,
    processId: process.pid,
    run: async () => {
      const build = await readBuild(options);
      const { record } = build;
      assertBuildIsOpen(record);
      const { draft } = await _createReportedBuild({ scope, record });
      const closedBuild = await updateBuild({
        scope,
        expectedBuild: build,
        nextRecord: {
          ...(record.state === "running"
            ? createInterruptedRecord(record)
            : record),
          state: "closed",
          updatedAt: new Date().toISOString(),
        },
      });
      return { scope, draft, record: closedBuild.record };
    },
  });
}
