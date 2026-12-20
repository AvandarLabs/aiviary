import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../../barePi/barePi.ts";
import { CALIBRATION_NEUTRAL_INPUT } from "../../calibration/calibration.ts";
import type {
  CalibrationManifest,
  CalibrationProbeRunner,
} from "../../calibration/calibration.ts";
import {
  getCampaignCleanInputHashesFromRoot,
  getCampaignSourceHashesFromRoot,
} from "../../campaign/recovery.ts";
import type { Campaign, ObservedCount } from "../../evidence/schemas.ts";
import { probeLaunch } from "../../launchProbe/launchProbe.ts";
import { loadScheduleManifest } from "../../schedule/schedule.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Repository root resolved from `cli/__tests__/`. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Shared synthetic SHA-256 digest A for CLI tests. */
export const DIG_A = `sha256:${"a".repeat(64)}`;

/** Shared synthetic SHA-256 digest B for CLI tests. */
export const DIG_B = `sha256:${"b".repeat(64)}`;

/** Shared synthetic 64-hex string for CLI tests. */
export const HEX_C = "c".repeat(64);

/** Cached repository pin digests reused across CLI tests. */
export type RepoPins = {
  bareId: string;
  legacyId: string;
  commonId: string;
  scheduleId: string;
  manifest: CalibrationManifest;
  cleanInputHashes: Campaign["cleanInputHashes"];
  sourceHashes: NonNullable<Campaign["sourceHashes"]>;
};

let cachedPins: RepoPins | undefined;

/** Loads pinned repo IDs and live hashes once per test file. */
export async function getPins(): Promise<RepoPins> {
  if (cachedPins !== undefined) {
    return cachedPins;
  }
  const [calRaw, cleanInputHashes, sourceHashes] = await Promise.all([
    readFile(join(REPO_ROOT, "evals", "magpie", "calibration.v1.json"), "utf8"),
    getCampaignCleanInputHashesFromRoot(REPO_ROOT),
    getCampaignSourceHashesFromRoot(REPO_ROOT),
  ]);
  const manifest = JSON.parse(calRaw) as CalibrationManifest;
  cachedPins = {
    bareId: manifest.bareId,
    legacyId: manifest.legacyId,
    commonId: manifest.commonId,
    scheduleId: loadScheduleManifest(REPO_ROOT).scheduleId,
    manifest,
    cleanInputHashes,
    sourceHashes,
  };
  return cachedPins;
}

/** Fast cached baseline verifier reusing loaded repo pins. */
export async function verifyCachedBaseline(): Promise<{ commonId: string }> {
  const pins = await getPins();
  return { commonId: pins.commonId };
}

/** Builds an observed non-negative integer count. */
export function obs(value: number): ObservedCount {
  return { status: "observed", value };
}

type StubProbeBodies = {
  bare: Buffer;
  vcc: Buffer;
  legacy: Buffer;
};

let cachedStubProbeBodies: Promise<StubProbeBodies> | undefined;

/** Captures one arm's canonical request body via `probeLaunch`. */
async function _captureArmBody(
  root: string,
  cwd: string,
  arm: "bare-pi" | "magpie-legacy",
  homeName: string,
): Promise<Record<string, unknown>> {
  const home = join(root, homeName);
  const entry =
    arm === "bare-pi"
      ? join(REPO_ROOT, "scripts", "magpie-eval", "barePi", "main.ts")
      : join(REPO_ROOT, "birds", "magpie-legacy", "src", "main.ts");
  const baseEnv = buildSterileArmEnv({ arm, home });
  const probe = await probeLaunch({
    entry,
    args: arm === "bare-pi" ? [] : ["--mode", "json", "--print"],
    cwd,
    env: { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] },
    input: CALIBRATION_NEUTRAL_INPUT,
    birdHome: home,
    home,
    fakeOllama: true,
  });
  const chat = probe.requests.find((req) => {
    return req.method === "POST" && req.url === "/v1/chat/completions";
  });
  const packageDir = probe.childEnv["PI_PACKAGE_DIR"] ?? "";
  const cloned = structuredClone(chat?.body) as Record<string, unknown>;
  const messages = cloned["messages"] as Array<{ content: unknown }>;
  if (messages[0] !== undefined && typeof messages[0].content === "string") {
    messages[0].content = messages[0].content
      .replaceAll(packageDir, `${EVAL_HOME_DIR}/launch/package`)
      .replaceAll(cwd, EVAL_CWD);
  }
  return cloned;
}

/** Captures canonical bare/vcc/legacy request bodies once for fast tests. */
async function _getStubProbeBodies(): Promise<StubProbeBodies> {
  cachedStubProbeBodies ??= (async (): Promise<StubProbeBodies> => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-stub-bodies-")),
    );
    try {
      const cwd = join(root, "app");
      await mkdir(cwd, { recursive: true });
      const bareObj = await _captureArmBody(root, cwd, "bare-pi", "bare-home");
      const legacyObj = await _captureArmBody(
        root,
        cwd,
        "magpie-legacy",
        "legacy-home",
      );
      const vccObj = structuredClone(legacyObj);
      const messages = vccObj["messages"] as Array<{ content: string }>;
      messages[0]!.content = messages[0]!.content.replace(
        /\n\n<addendum>\n[\s\S]*?\n<\/addendum>/,
        "",
      );
      return {
        bare: Buffer.from(JSON.stringify(bareObj), "utf8"),
        vcc: Buffer.from(JSON.stringify(vccObj), "utf8"),
        legacy: Buffer.from(JSON.stringify(legacyObj), "utf8"),
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  })();
  return cachedStubProbeBodies;
}

/** Builds a fast deterministic `runProbe` stub for real `calibrate()` tests. */
export async function makeStubProbeRunner(
  onProbe?: (label: string) => Promise<void> | void,
): Promise<CalibrationProbeRunner> {
  const bodies = await _getStubProbeBodies();
  const tokens: Record<string, number> = {
    bare: 20,
    branding: 20,
    theme: 20,
    "model-lock": 21,
    "dir-guard": 21,
    "loop-guard": 21,
    vcc: 25,
    addendum: 30,
    "unmodified-legacy": 30,
  };
  return async (probe) => {
    await onProbe?.(probe.label);
    const body =
      probe.label === "vcc"
        ? bodies.vcc
        : probe.label === "addendum" || probe.label === "unmodified-legacy"
          ? bodies.legacy
          : bodies.bare;
    return {
      label: probe.label,
      body,
      firstPromptTokens: obs(tokens[probe.label] ?? 20),
    };
  };
}

/** Captures stdout and stderr streams for deterministic CLI tests. */
export function captureStreams(): {
  stdout: string[];
  stderr: string[];
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    writeStdout: (text) => {
      stdout.push(text);
    },
    writeStderr: (text) => {
      stderr.push(text);
    },
  };
}
