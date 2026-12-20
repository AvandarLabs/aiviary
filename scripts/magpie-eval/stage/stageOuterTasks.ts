import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { OUTER_TASK_IDS, OUTER_TASKS } from "../schedule/schedule.ts";
import { verifyStagedImage } from "./stageAssets.ts";
import type {
  ClassifyVerifierControlOptions,
  DockerStageInspector,
  L1ControlVerdict,
  StagedTaskVerifier,
  StageManifest,
  VerifierControlRunner,
} from "./stageTypes.ts";

/** Options accepted by `verifyStagedOuterTasks`. */
export type VerifyStagedOuterTasksOptions = {
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  inspector: Readonly<DockerStageInspector>;
  taskVerifier: StagedTaskVerifier;
  controlRunner: VerifierControlRunner;
};

type VerifyTaskControlsOptions = {
  taskId: (typeof OUTER_TASK_IDS)[number];
  taskDir: string;
  imageId: string;
  expectedTestShSha256: string;
  controlRunner: VerifierControlRunner;
};

/**
 * Classifies one offline positive or negative verifier control run. A
 * bootstrap failure, tampered `tests/test.sh`, missing reward, or zero
 * collected tests (even with reward 0) fails as an infrastructure fault.
 *
 * @param options Control mode, expected `tests/test.sh` hash, and counts.
 * @returns `{ ok: true }` when valid, else `{ ok: false, reason }`.
 */
export function classifyVerifierControl(
  options: Readonly<ClassifyVerifierControlOptions>,
): L1ControlVerdict {
  if (
    options.testShBeforeSha256 !== options.expectedTestShSha256 ||
    options.testShAfterSha256 !== options.expectedTestShSha256
  ) {
    return { ok: false, reason: "pin_mismatch" };
  }
  if (!options.bootstrapOk) {
    return { ok: false, reason: "bootstrap_failed" };
  }
  if (options.collected <= 0) {
    return { ok: false, reason: "no_tests_collected" };
  }
  if (options.reward === null) {
    return { ok: false, reason: "missing_reward" };
  }
  if (options.mode === "negative") {
    return options.reward === 0 && options.failed > 0
      ? { ok: true }
      : { ok: false, reason: "staging_failed" };
  }
  return options.reward === 1 &&
    options.failed === 0 &&
    options.passed === options.collected
    ? { ok: true }
    : { ok: false, reason: "staging_failed" };
}

/** Verifies exact 3-task directory allowlist inside `$inputs/tasks`. */
async function _assertExactTaskDirs(tasksDir: string): Promise<void> {
  const dirents = await readdir(tasksDir, { withFileTypes: true });
  const present = dirents
    .filter((entry) => {
      return !entry.name.startsWith(".");
    })
    .map((entry) => {
      return entry.name;
    })
    .sort();
  const expectedNames = [...OUTER_TASK_IDS].sort();
  const matches =
    present.length === expectedNames.length &&
    present.every((name, index) => {
      return name === expectedNames[index];
    });
  if (!matches) {
    throw new Error(
      `Staged tasks directory must contain exactly [${expectedNames.join(", ")}], found [${present.join(", ")}].`,
    );
  }
}

/** Runs offline negative and positive controls for one staged outer task. */
async function _verifyTaskControls(
  options: Readonly<VerifyTaskControlsOptions>,
): Promise<void> {
  const modes = ["negative", "positive"] as const;
  await Promise.all(
    modes.map(async (mode) => {
      const outcome = await options.controlRunner({
        taskId: options.taskId,
        taskDir: options.taskDir,
        imageId: options.imageId,
        mode,
      });
      const verdict = classifyVerifierControl({
        ...outcome,
        mode,
        expectedTestShSha256: options.expectedTestShSha256,
      });
      if (!verdict.ok) {
        throw new Error(
          `Offline ${mode} verifier control failed for ${options.taskId} (${verdict.reason}).`,
        );
      }
    }),
  );
}

/** Verifies one allowlisted outer task directory, image, and controls. */
async function _verifyOneOuterTask(
  options: Readonly<VerifyStagedOuterTasksOptions>,
  allowlisted: Readonly<(typeof OUTER_TASKS)[number]>,
): Promise<void> {
  const pinned = options.manifest.tasks[allowlisted.id];
  if (pinned.harborDigest !== allowlisted.digest) {
    throw new Error(
      `Manifest digest for ${allowlisted.id} does not match tasks.v1.json.`,
    );
  }
  const taskDir = join(options.inputsDir, "tasks", allowlisted.id);
  const actual = await options.taskVerifier(taskDir, allowlisted.id);
  const hashesMatch =
    actual.harborDigest === allowlisted.digest &&
    actual.instructionSha256 === pinned.instructionSha256 &&
    actual.environmentTreeSha256 === pinned.environmentTreeSha256 &&
    actual.testsTreeSha256 === pinned.testsTreeSha256 &&
    actual.testShSha256 === pinned.testShSha256;
  if (!hashesMatch) {
    throw new Error(
      `Staged outer task ${allowlisted.id} hash verification failed.`,
    );
  }
  await verifyStagedImage({
    inputsDir: options.inputsDir,
    pinned: pinned.image,
    expectedPlatform: options.manifest.platform,
    inspector: options.inspector,
    label: `outer image ${allowlisted.id}`,
  });
  await _verifyTaskControls({
    taskId: allowlisted.id,
    taskDir,
    imageId: pinned.image.imageId,
    expectedTestShSha256: pinned.testShSha256,
    controlRunner: options.controlRunner,
  });
}

/** Verifies exact 3-task directory allowlist, digests, images, and controls. */
export async function verifyStagedOuterTasks(
  options: Readonly<VerifyStagedOuterTasksOptions>,
): Promise<void> {
  await _assertExactTaskDirs(join(options.inputsDir, "tasks"));
  await Promise.all(
    OUTER_TASKS.map((allowlisted) => {
      return _verifyOneOuterTask(options, allowlisted);
    }),
  );
}
