import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { buildArmArgv } from "../barePi/barePi.ts";
import { canonicalizeJson } from "../baseline/baseline.ts";
import { verifyPersistedCalibration } from "../calibration/calibration.ts";
import { assertCampaignPinsUnchanged } from "../campaign/recovery.ts";
import {
  assertNoLeakedBytes,
  parseJsonStrictSafe,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import {
  buildCalibrationChildArgv,
  SUMMARY_SCHEMA,
} from "../evidence/schemas.ts";
import type { Campaign, Resource } from "../evidence/schemas.ts";
import {
  buildSmevalsGradeArgv,
  buildSmevalsReportArgv,
  buildSmevalsRunArgv,
} from "../inner/inner.ts";
import { buildHarborRunArgv } from "../outer/outer.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import {
  assertCanonicalSchedule,
  buildSchedule,
} from "../schedule/schedule.ts";
import { getErrorCode, readRegularNoFollow } from "../shared/fsNoFollow.ts";
import { isBoundaryFaultError } from "../supervisor/cgroup.ts";
import { buildAnsweringInvocation } from "./cliArgs.ts";
import {
  CLI_COMMAND,
  type EvalCommand,
  type RunReportCommandOptions,
} from "./cliTypes.ts";

const RAW_SUBPROCESS_MESSAGE_RE =
  /^(?:Command failed:|Colima cgroup command exited |\S+ exited with status )/i;
const DOCKER_TMP_HOST_PREFIX_RE =
  /\/(?:Users|home)\/[^/\s"'`]+\/\.cache\/avandar-magpie-docker-tmp(?=\/)/g;
const HOST_PATH_REDACT_RE =
  /(?:\/(?:Users|home)\/[^\s"'`]+|\/private\/(?:var|tmp)\/[^\s"'`]+)/g;
const MAX_CLI_DIAGNOSTIC_LENGTH = 360;

/** Reads an existing canonical non-symlink regular file safely. */
async function _readCanonicalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const bytes = await readRegularNoFollow(filePath, label);
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return bytes;
}

/** Maps a persisted resource calibration label to its child-argv label. */
function _getEffectiveCalibrationLabel(
  resource: Readonly<Resource>,
): Exclude<Resource["calibrationLabel"], "arm-final"> {
  if (resource.calibrationLabel !== "arm-final") {
    return resource.calibrationLabel;
  }
  return resource.arm === "bare-pi" ? "bare" : "addendum";
}

/** Verifies arm wrapper/child argv templates inside `resources`. */
function _verifyPlannedResourceTemplates(resources: readonly Resource[]): void {
  resources.forEach((resource) => {
    const expectedWrapper = buildArmArgv(resource.arm);
    const effectiveLabel = _getEffectiveCalibrationLabel(resource);
    const expectedChild = buildCalibrationChildArgv(effectiveLabel);
    if (
      canonicalizeJson(resource.childArgv) !== canonicalizeJson(expectedChild)
    ) {
      throw new Error(`Planned childArgv drift for ${resource.arm}.`);
    }
    if (
      resource.calibrationLabel === "arm-final" &&
      canonicalizeJson(resource.wrapperArgv) !==
        canonicalizeJson(expectedWrapper)
    ) {
      throw new Error(`Planned wrapperArgv drift for ${resource.arm}.`);
    }
  });
}

/** Reconstructs planned commands and schedule offline without running slots. */
function _verifyPlannedCommandsOffline(options: {
  campaign: Readonly<Campaign>;
  resources: readonly Resource[];
  repoRoot: string;
}): void {
  const slots = buildSchedule(options.campaign.contractId, {
    root: options.repoRoot,
  });
  assertCanonicalSchedule(slots, options.campaign.contractId, {
    root: options.repoRoot,
  });
  const freshSlots = buildSchedule(options.campaign.contractId, {
    root: options.repoRoot,
  });
  if (canonicalizeJson(freshSlots) !== canonicalizeJson(slots)) {
    throw new Error("Fresh schedule reconstruction drifted from pinned plan.");
  }
  slots.forEach((slot) => {
    if (slot.tier === "inner") {
      buildSmevalsRunArgv({
        evalDir: "evals/magpie/inner",
        arm: slot.arm,
        task: slot.task,
        runsDir: "$SCRATCH/runs",
      });
      buildSmevalsGradeArgv({
        evalDir: "evals/magpie/inner",
        runsDir: "$SCRATCH/runs",
      });
      buildSmevalsReportArgv({
        evalDir: "evals/magpie/inner",
        runsDir: "$SCRATCH/runs",
      });
      return;
    }
    buildHarborRunArgv({
      taskDir: `$INPUTS/tasks/${slot.task}`,
      arm: slot.arm,
      jobConfig: "evals/magpie/outer/job.yaml",
      jobName: `${slot.pairId}-${slot.arm}`,
      jobsDir: "$SCRATCH/jobs",
    });
  });
  _verifyPlannedResourceTemplates(options.resources);
}

/** Verifies existing `summary.json` bytes or saves it when absent. */
async function _verifyOrSaveSummaryBytes(
  canonicalOut: string,
  summary: Readonly<Summary>,
): Promise<void> {
  const summaryPath = join(canonicalOut, "summary.json");
  const expectedText = `${JSON.stringify(summary, undefined, 2)}\n`;
  let existingBytes: Buffer | undefined;
  try {
    existingBytes = await _readCanonicalRegularFile(
      summaryPath,
      "summary.json",
    );
  } catch (error: unknown) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }
  if (existingBytes === undefined) {
    await saveEvidence({ out: canonicalOut, kind: "summary", value: summary });
    return;
  }
  const actualText = existingBytes.toString("utf8");
  const parsed = parseJsonStrictSafe(
    actualText,
    SUMMARY_SCHEMA,
    "summary.json",
  );
  assertNoLeakedBytes(parsed, existingBytes, {
    label: "summary",
    forbiddenPaths: [canonicalOut],
  });
  if (
    actualText !== expectedText ||
    parsed.summarySha256 !== summary.summarySha256
  ) {
    throw new Error(
      "Regenerated summary bytes differ from retained summary.json; drift detected.",
    );
  }
}

/** Promotes L5 gate when offline replay verifies a completed L4 campaign. */
async function _promoteL5IfComplete(
  canonicalOut: string,
  campaign: Readonly<Campaign>,
  summary: Readonly<Summary>,
): Promise<void> {
  if (
    summary.complete &&
    campaign.gates.L4 === "passed" &&
    campaign.gates.L5 !== "passed"
  ) {
    await saveEvidence({
      out: canonicalOut,
      kind: "campaign",
      value: { ...campaign, gates: { ...campaign.gates, L5: "passed" } },
    });
  }
}

/** Handles `report` command offline with zero model or grader calls. */
export async function runReportCommand(
  options: Readonly<RunReportCommandOptions>,
): Promise<number> {
  const { canonicalOut, repoRoot, deps, reporter } = options;
  reporter.progress(
    "Verifying versioned source hashes, planned commands, and replaying summary offline",
  );
  const { campaign, resources, attempts } = await readEvidence(canonicalOut);
  const manifest = await assertCampaignPinsUnchanged(
    campaign,
    repoRoot,
    deps.verifyRepoBaseline,
  );
  if (attempts.length > 0 && campaign.gates.L2 !== "passed") {
    throw new Error(
      "Persisted attempts require passed gate L2 (calibrate) before replay.",
    );
  }
  verifyPersistedCalibration({ campaign, resources, manifest });
  reporter.verbose("Checking planned commands and fresh schedule offline");
  _verifyPlannedCommandsOffline({ campaign, resources, repoRoot });
  const summary = buildReport({
    campaign,
    resources,
    attempts,
    root: repoRoot,
  });
  await _verifyOrSaveSummaryBytes(canonicalOut, summary);
  await _promoteL5IfComplete(canonicalOut, campaign, summary);
  reporter.stdoutJson(summary);
  if (!summary.complete) {
    reporter.error(
      `Report is incomplete (${summary.completedPairs}/11 pairs; reasons: ${summary.reasonCodes.join(", ")}).`,
      `Complete remaining gates, then retry: ${CLI_COMMAND} report --out <dir>`,
    );
    return 1;
  }
  reporter.success(
    `L5 offline replay verified (${summary.summarySha256.slice(0, 12)}).`,
  );
  return 0;
}

/** Detects Node `execFile`/`spawn` errors embedding raw command or stderr. */
function _isRawSubprocessError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("stderr" in error || "cmd" in error || "killed" in error) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return RAW_SUBPROCESS_MESSAGE_RE.test(message.trim());
}

/** Replaces ASCII control characters with spaces without control regexes. */
function _stripControlChars(text: string): string {
  return [...text]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? " " : character;
    })
    .join("");
}

/** Strips host paths, newlines, control chars, and long tails from errors. */
function _sanitizeCliDiagnosticText(
  rawMessage: string,
  forbiddenPaths: readonly string[],
): string {
  const firstLine = rawMessage.split(/\r?\n/)[0] ?? "";
  let cleaned = _stripControlChars(firstLine);
  forbiddenPaths.forEach((hostPath) => {
    if (hostPath !== "") {
      cleaned = cleaned.split(hostPath).join("<redacted-path>");
    }
  });
  cleaned = cleaned
    .replace(DOCKER_TMP_HOST_PREFIX_RE, "$DOCKER_TMP")
    .replace(HOST_PATH_REDACT_RE, "<redacted-path>")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") {
    return "Operation failed (details redacted).";
  }
  return cleaned.length > MAX_CLI_DIAGNOSTIC_LENGTH
    ? `${cleaned.slice(0, MAX_CLI_DIAGNOSTIC_LENGTH - 3)}...`
    : cleaned;
}

/** Formats an operational CLI failure without leaking stderr or host paths. */
export function formatCliFailure(
  error: unknown,
  command: EvalCommand,
  forbiddenPaths: readonly string[],
): { message: string; fix: string } {
  const invocation = buildAnsweringInvocation(command);
  if (isBoundaryFaultError(error)) {
    return {
      message: error.message,
      fix: `${error.boundaryFault.retryHint} (${invocation})`,
    };
  }
  if (_isRawSubprocessError(error)) {
    return {
      message:
        "Subprocess fault [process_error] on native:command (raw stderr redacted).",
      fix: `Check host runtime prerequisites and retry: ${invocation}`,
    };
  }
  return {
    message: _sanitizeCliDiagnosticText(
      error instanceof Error ? error.message : String(error),
      forbiddenPaths,
    ),
    fix: `Check prerequisites and retry: ${invocation}`,
  };
}
