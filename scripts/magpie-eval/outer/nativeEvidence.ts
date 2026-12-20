import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sha256Hex } from "../baseline/baseline.ts";
import type { ReasonCode } from "../evidence/schemas.ts";
import type { Slot } from "../schedule/schedule.ts";
import { toPosixRelative } from "../shared/fsNoFollow.ts";
import { readOptionalCanonicalUtf8 } from "./outerTypes.ts";
import type { VerifierTestCounts } from "./outerTypes.ts";
import { reconcileVerifierSources } from "./verifierParse.ts";

const ISO_TIMESTAMP_RE =
  /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;

/** Validates an ISO-8601 timestamp with timezone offset and real date. */
function _isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number.parseInt(match[1] ?? "0", 10);
  const month = Number.parseInt(match[2] ?? "0", 10);
  const day = Number.parseInt(match[3] ?? "0", 10);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

const TRIAL_RESULT_SCHEMA = z.looseObject({
  id: z.string().min(1),
  task_name: z.string().min(1),
  trial_name: z.string().min(1),
  finished_at: z.string().refine(_isValidIsoTimestamp),
  config: z.looseObject({
    agent: z.looseObject({
      model_name: z.string().nullable().optional(),
      kwargs: z
        .looseObject({
          arm: z.string().optional(),
        })
        .optional(),
    }),
  }),
  agent_info: z.looseObject({
    name: z.string().min(1),
  }),
  agent_result: z
    .looseObject({
      metadata: z
        .looseObject({
          arm: z.string().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  verifier_result: z
    .looseObject({
      rewards: z.record(z.string(), z.number().finite()).nullable().optional(),
    })
    .nullable(),
  exception_info: z
    .looseObject({
      exception_type: z.string().min(1),
    })
    .nullable(),
});

type TrialResultRecord = z.infer<typeof TRIAL_RESULT_SCHEMA>;

/** Reconciled evidence read from a single native Harbor trial directory. */
export type NativeTrialEvidence = {
  nativeRunId: string;
  nativeTrialId: string | null;
  hasValidTerminalRecord: boolean;
  identityFault?: ReasonCode;
  exceptionType?: string;
  nativeAgentTimeout: boolean;
  verifierTimeout: boolean;
  rewardMismatch: boolean;
  countsConflict: boolean;
  reward: number | null;
  counts?: VerifierTestCounts;
};

/** Requires exactly one native Harbor trial dir under `<jobs>/<jobName>`. */
async function _findSingleTrialDir(
  jobsDir: string,
  jobName: string,
): Promise<string> {
  const jobRoot = join(jobsDir, jobName);
  const dirents = await readdir(jobRoot, { withFileTypes: true }).catch(() => {
    throw new Error(
      `Expected exactly one trial directory under ${jobName}, found none.`,
    );
  });
  const dirs = dirents
    .filter((entry) => {
      return entry.isDirectory() && !entry.name.startsWith(".");
    })
    .map((entry) => {
      return join(jobRoot, entry.name);
    })
    .sort();
  if (dirs.length !== 1 || dirs[0] === undefined) {
    throw new Error(
      `Expected exactly one trial directory under ${jobName}, found ${dirs.length}.`,
    );
  }
  return dirs[0];
}

/** Extracts a finite `[0, 1]` reward value from `result.json`, or `null`. */
function _extractTrialRewardValue(
  trialResult: Readonly<TrialResultRecord> | undefined,
): number | null {
  const rewardsMap = trialResult?.verifier_result?.rewards;
  if (rewardsMap === undefined || rewardsMap === null) {
    return null;
  }
  const candidate =
    typeof rewardsMap.reward === "number"
      ? rewardsMap.reward
      : Object.values(rewardsMap)[0];
  if (
    typeof candidate === "number" &&
    Number.isFinite(candidate) &&
    candidate >= 0 &&
    candidate <= 1
  ) {
    return candidate;
  }
  return null;
}

/** Extracts numeric reward from `result.json` and reconciles `reward.txt`. */
function _extractReconciledReward(
  rewardTxt: string | undefined,
  trialResult: Readonly<TrialResultRecord> | undefined,
): { reward: number | null; mismatch: boolean } {
  const resultReward = _extractTrialRewardValue(trialResult);
  if (resultReward === null) {
    return { reward: null, mismatch: false };
  }
  if (rewardTxt !== undefined && rewardTxt.trim() !== "") {
    const parsedFile = Number(rewardTxt.trim());
    if (
      !Number.isFinite(parsedFile) ||
      parsedFile < 0 ||
      parsedFile > 1 ||
      parsedFile !== resultReward
    ) {
      return { reward: null, mismatch: true };
    }
  }
  return { reward: resultReward, mismatch: false };
}

/** Validates task name, arm, model, and agent identity on `result.json`. */
function _validateTrialIdentity(
  trialResult: Readonly<TrialResultRecord>,
  slot: Readonly<Slot>,
  expectedHarborRef: string,
): ReasonCode | undefined {
  if (
    trialResult.task_name !== slot.task &&
    trialResult.task_name !== expectedHarborRef
  ) {
    return "pin_mismatch";
  }
  if (
    trialResult.agent_info !== undefined &&
    trialResult.agent_info.name !== "magpie-harbor"
  ) {
    return "pin_mismatch";
  }
  const modelName = trialResult.config?.agent?.model_name;
  if (
    modelName !== undefined &&
    modelName !== null &&
    modelName !== slot.model
  ) {
    return "pin_mismatch";
  }
  const configArm = trialResult.config?.agent?.kwargs?.arm;
  const metadataArm = trialResult.agent_result?.metadata?.arm;
  const observedArms = [configArm, metadataArm].filter(
    (value): value is string => {
      return value !== undefined;
    },
  );
  if (
    observedArms.length === 0 ||
    observedArms.some((arm) => {
      return arm !== slot.arm;
    })
  ) {
    return "pin_mismatch";
  }
  return undefined;
}

/** Parses optional `result.json` strictly into a validated terminal record. */
function _parseTerminalTrialResult(
  resultText: string | undefined,
): TrialResultRecord | undefined {
  if (resultText === undefined) {
    return undefined;
  }
  try {
    const parsed = TRIAL_RESULT_SCHEMA.safeParse(JSON.parse(resultText));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Reads raw optional native Harbor trial result and verifier files. */
async function _readRawTrialFiles(trialDir: string): Promise<{
  resultText: string | undefined;
  rewardTxt: string | undefined;
  stdoutText: string | undefined;
  ctrfJson: string | undefined;
}> {
  const [resultText, rewardTxt, stdoutText, ctrfJson] = await Promise.all([
    readOptionalCanonicalUtf8(
      join(trialDir, "result.json"),
      "trial result.json",
    ),
    readOptionalCanonicalUtf8(
      join(trialDir, "verifier", "reward.txt"),
      "reward.txt",
    ),
    readOptionalCanonicalUtf8(
      join(trialDir, "verifier", "test-stdout.txt"),
      "test-stdout.txt",
    ),
    readOptionalCanonicalUtf8(
      join(trialDir, "verifier", "ctrf.json"),
      "ctrf.json",
    ),
  ]);
  return { resultText, rewardTxt, stdoutText, ctrfJson };
}

/** Reads native Harbor trial `result.json`, `reward.txt`, and verifier logs. */
export async function readNativeTrialEvidence(
  jobsDir: string,
  jobName: string,
  slot: Readonly<Slot>,
  expectedHarborRef: string,
): Promise<NativeTrialEvidence> {
  const nativeRunId = `harbor-${sha256Hex(jobName).slice(0, 16)}`;
  const trialDir = await _findSingleTrialDir(jobsDir, jobName);
  const relativeTrial = toPosixRelative(jobsDir, trialDir);
  const nativeTrialId = `trial-${sha256Hex(relativeTrial).slice(0, 16)}`;
  const files = await _readRawTrialFiles(trialDir);
  const trialResult = _parseTerminalTrialResult(files.resultText);
  const exceptionType = trialResult?.exception_info?.exception_type;
  const reconciled = _extractReconciledReward(files.rewardTxt, trialResult);
  const reconciledCounts = reconcileVerifierSources({
    ctrfJson: files.ctrfJson,
    stdoutText: files.stdoutText,
  });
  return {
    nativeRunId,
    nativeTrialId,
    hasValidTerminalRecord: trialResult !== undefined,
    identityFault:
      trialResult === undefined
        ? undefined
        : _validateTrialIdentity(trialResult, slot, expectedHarborRef),
    exceptionType,
    nativeAgentTimeout: exceptionType === "AgentTimeoutError",
    verifierTimeout: exceptionType === "VerifierTimeoutError",
    rewardMismatch: reconciled.mismatch,
    countsConflict: reconciledCounts.conflict,
    reward: reconciled.reward,
    counts: reconciledCounts.counts,
  };
}
