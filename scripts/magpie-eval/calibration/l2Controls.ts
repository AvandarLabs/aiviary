import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  BARE_PI_LOCKED_MODEL,
  buildSterileArmEnv,
  EVAL_PATH,
} from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { createMeter } from "../meter/meter.ts";
import type { ProcessExitInfo } from "../meter/meter.ts";
import { resolveLocalUpstream, startRelay } from "../relay/relay.ts";
import type { L2ControlVerification } from "./calibration.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_UPSTREAM = new URL("http://127.0.0.1:11434");
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;
/** Pinned local Ollama model SHA-256 digest required before inference. */
export const PINNED_OLLAMA_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0" as const;

/** Required loaded active context length for the pinned Ollama model. */
export const PINNED_OLLAMA_ACTIVE_CONTEXT = 131072 as const;

const DEFAULT_EXPECTED_MODEL_DIGEST = PINNED_OLLAMA_MODEL_DIGEST;
const DEFAULT_EXPECTED_ACTIVE_CONTEXT = PINNED_OLLAMA_ACTIVE_CONTEXT;
const DEFAULT_CONTROL_TIMEOUT_MS = 120_000 as const;
const DEFAULT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 2_000 as const;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const CONTROL_NOTE_FILE = "note.txt" as const;
const CONTROL_NOTE_INITIAL = "STATUS=PENDING\n" as const;
const CONTROL_NOTE_EXPECTED = "STATUS=DONE" as const;

const BARE_EDIT_PROMPT =
  "Use the edit tool to replace STATUS=PENDING with STATUS=DONE in note.txt, then reply OK." as const;

const LEGACY_EDIT_AND_RECALL_PROMPT =
  'First use the edit tool to replace STATUS=PENDING with STATUS=DONE in note.txt. Next call the vcc_recall tool with {"mode":"touched"} to verify on-disk session recall. Then reply OK.' as const;

const OLLAMA_MODEL_ENTRY_SCHEMA = z.looseObject({
  name: z.string().min(1),
  digest: z.string().min(1).optional(),
  context_length: z.number().int().positive().optional(),
});

const OLLAMA_LIST_RESPONSE_SCHEMA = z.looseObject({
  models: z.array(OLLAMA_MODEL_ENTRY_SCHEMA),
});

const OBSERVE_LOG_RECORD_SCHEMA = z.looseObject({
  kind: z.string().min(1),
  blocked: z.boolean().optional(),
  redirectedToFake: z.boolean().optional(),
});

const PI_TOOL_RESULT_PART_SCHEMA = z.looseObject({
  text: z.string().optional(),
});

const PI_TOOL_RESULT_OBJECT_SCHEMA = z.looseObject({
  content: z.array(PI_TOOL_RESULT_PART_SCHEMA).optional(),
});

const PI_TOOL_RESULT_SCHEMA = z.union([
  z.string(),
  PI_TOOL_RESULT_OBJECT_SCHEMA,
]);

const PI_JSONL_EVENT_SCHEMA = z.looseObject({
  type: z.string().min(1),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  result: z.unknown().optional(),
});

/** Observed Ollama model metadata entry from `/api/tags` or `/api/ps`. */
export type OllamaModelRecord = {
  name: string;
  digest?: string;
  contextLength?: number;
};

/** Shared local Ollama residency client exposing full digest and active context. */
export type OllamaResidencyClient = {
  listTags: () => Promise<OllamaModelRecord[]>;
  listRunning: () => Promise<OllamaModelRecord[]>;
  warmModel: () => Promise<void>;
};

/** Observed pinned Ollama model digest and loaded active context length. */
export type LoadedModelMetadata = {
  modelDigest: string;
  activeContext: number;
};

/** Observed installed Ollama model digest and optional loaded active context. */
export type InstalledModelMetadata = {
  modelDigest: string;
  activeContext?: number;
};

/** Options accepted by `assertExpectedLoadedModel`. */
export type AssertExpectedLoadedModelOptions = {
  upstream?: URL;
  expectedModelDigest?: string;
  expectedActiveContext?: number;
};

/** Options accepted by `runLiveL2Controls`. */
export type RunLiveL2ControlsOptions = {
  root?: string;
  upstream?: URL;
  path?: string;
  expectedModelDigest?: string;
  expectedActiveContext?: number;
  timeoutMs?: number;
  maxStdoutBytes?: number;
};

type ArmControlProcessSpecOptions = {
  arm: Arm;
  root: string;
  probeDir: string;
  homeDir: string;
  relayUrl: URL;
  path?: string;
};

type SpawnArmControlChildOptions = {
  arm: Arm;
  root: string;
  probeDir: string;
  homeDir: string;
  cwd: string;
  relayUrl: URL;
  prompt: string;
  path?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
};

type SpawnedArmControlResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdoutExceeded: boolean;
  stdoutLines: string[];
};

type StartL2ControlRelayOptions = {
  upstream: URL;
  arm: Arm;
  root: string;
  packageDir: string;
  cwd: string;
  meter: ReturnType<typeof createMeter>;
};

type EvaluateArmControlOutcomeOptions = {
  arm: Arm;
  probeDir: string;
  cwd: string;
  homeDir: string;
  child: Readonly<SpawnedArmControlResult>;
  meter: ReturnType<typeof createMeter>;
};

type ArmControlOutcome = {
  editEvents: number;
  callStarts: number;
  recallVerified: boolean;
  sessionOnDisk: boolean;
  localRoutesOnly: boolean;
};

type DisposableArmControlOptions = {
  arm: Arm;
  root: string;
  upstream: URL;
  prompt: string;
  path?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
};

/** Returns true iff `name` matches the pinned local model tag. */
function _matchesPinnedModel(name: string): boolean {
  return name === PINNED_MODEL_ID || name === `${PINNED_MODEL_ID}:latest`;
}

/** Normalizes a raw Ollama digest string into `sha256:<64-hex>`. */
function _normalizeModelDigest(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (SHA256_DIGEST_RE.test(trimmed)) {
    return trimmed;
  }
  if (HEX_64_RE.test(trimmed)) {
    return `sha256:${trimmed}`;
  }
  throw new Error(`Invalid Ollama model digest format: ${raw}`);
}

/** Validates Ollama `/api/tags` or `/api/ps` JSON and normalizes digests. */
export function parseOllamaModelList(
  payload: unknown,
  endpoint: string,
): OllamaModelRecord[] {
  const parsed = OLLAMA_LIST_RESPONSE_SCHEMA.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`Invalid Ollama JSON response from ${endpoint}.`);
  }
  return parsed.data.models.map((entry) => {
    return {
      name: entry.name,
      digest:
        entry.digest === undefined
          ? undefined
          : _normalizeModelDigest(entry.digest),
      contextLength: entry.context_length,
    };
  });
}

/** Queries a local Ollama JSON list endpoint on the pinned local address. */
async function _fetchPinnedOllamaList(
  baseUrl: string,
  path: "/api/tags" | "/api/ps",
): Promise<OllamaModelRecord[]> {
  const res = await fetch(`${baseUrl}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`Local Ollama ${path} returned HTTP ${res.status}.`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch (error: unknown) {
    throw new Error(`Invalid Ollama JSON response from ${path}.`, {
      cause: error,
    });
  }
  return parseOllamaModelList(payload, path);
}

/**
 * Creates a shared local Ollama residency client pinned via
 * `resolveLocalUpstream`, exposing installed/loaded digests and active
 * `context_length` across calibration, campaign, and slot supervision.
 *
 * @param upstream Local Ollama origin URL.
 * @returns Shared `OllamaResidencyClient`.
 */
export async function createPinnedOllamaClient(
  upstream: URL = DEFAULT_UPSTREAM,
): Promise<OllamaResidencyClient> {
  const pinned = await resolveLocalUpstream(upstream);
  const host = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const baseUrl = `http://${host}:${pinned.port}`;
  return {
    listTags: () => {
      return _fetchPinnedOllamaList(baseUrl, "/api/tags");
    },
    listRunning: () => {
      return _fetchPinnedOllamaList(baseUrl, "/api/ps");
    },
    warmModel: async () => {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: PINNED_MODEL_ID,
          stream: false,
          max_tokens: 1,
          messages: [{ role: "user", content: "Reply OK." }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        throw new Error(`Ollama warm-up returned HTTP ${res.status}.`);
      }
    },
  };
}

/**
 * Validates that the pinned local model is installed in `tags` with an
 * unambiguous SHA-256 digest matching `expectedModelDigest` when supplied.
 *
 * @param tags Parsed `/api/tags` model records.
 * @param options Optional expected model digest pin.
 * @returns Verified normalized `modelDigest`.
 */
export function resolveInstalledPinnedModel(
  tags: readonly OllamaModelRecord[],
  options: Readonly<{ expectedModelDigest?: string }> = {},
): { modelDigest: string } {
  const matches = tags.filter((item) => {
    return _matchesPinnedModel(item.name);
  });
  if (matches.length === 0) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} is not installed in Ollama /api/tags.`,
    );
  }
  const normalizedDigests = matches.map((entry) => {
    if (entry.digest === undefined) {
      throw new Error(
        `Pinned local model ${PINNED_MODEL_ID} digest missing from Ollama /api/tags.`,
      );
    }
    return _normalizeModelDigest(entry.digest);
  });
  const uniqueDigests = [...new Set(normalizedDigests)];
  if (uniqueDigests.length !== 1 || uniqueDigests[0] === undefined) {
    throw new Error(
      `Conflicting digests for pinned local model ${PINNED_MODEL_ID} in Ollama /api/tags.`,
    );
  }
  const expectedDigest =
    options.expectedModelDigest === undefined
      ? undefined
      : _normalizeModelDigest(options.expectedModelDigest);
  if (expectedDigest !== undefined && uniqueDigests[0] !== expectedDigest) {
    throw new Error(
      `Ollama /api/tags model digest mismatch: expected ${expectedDigest}, got ${uniqueDigests[0]}.`,
    );
  }
  return { modelDigest: uniqueDigests[0] };
}

/**
 * Validates a loaded pinned model entry in `/api/ps`, returning `undefined`
 * only when the model is not currently resident and throwing on any same-name
 * digest or active `context_length` drift.
 *
 * @param running Parsed `/api/ps` model records.
 * @param options Expected digest and active context length pins.
 * @returns Verified `LoadedModelMetadata`, or `undefined` when unloaded.
 */
export function resolveLoadedPinnedModel(
  running: readonly OllamaModelRecord[],
  options: Readonly<{
    expectedModelDigest: string;
    expectedActiveContext: number;
  }>,
): LoadedModelMetadata | undefined {
  const matches = running.filter((item) => {
    return _matchesPinnedModel(item.name);
  });
  if (matches.length === 0) {
    return undefined;
  }
  const expectedDigest = _normalizeModelDigest(options.expectedModelDigest);
  matches.forEach((entry) => {
    if (entry.digest === undefined) {
      throw new Error(
        `Loaded pinned model ${PINNED_MODEL_ID} digest missing from Ollama /api/ps.`,
      );
    }
    const loadedDigest = _normalizeModelDigest(entry.digest);
    if (loadedDigest !== expectedDigest) {
      throw new Error(
        `Ollama /api/ps model digest mismatch: expected ${expectedDigest}, got ${loadedDigest}.`,
      );
    }
    if (entry.contextLength !== options.expectedActiveContext) {
      throw new Error(
        `Ollama /api/ps active context mismatch: expected ${options.expectedActiveContext}, got ${String(entry.contextLength)}.`,
      );
    }
  });
  return {
    modelDigest: expectedDigest,
    activeContext: options.expectedActiveContext,
  };
}

/**
 * Observes the installed pinned model digest from `/api/tags` and, when the
 * model is currently loaded in `/api/ps`, its active `context_length` (after
 * checking `/api/ps` digest agreement).
 *
 * @param upstream Local Ollama origin URL.
 * @returns Normalized `modelDigest` and optional loaded `activeContext`.
 */
export async function observeInstalledModelMetadata(
  upstream: URL = DEFAULT_UPSTREAM,
): Promise<InstalledModelMetadata> {
  const client = await createPinnedOllamaClient(upstream);
  const [tags, running] = await Promise.all([
    client.listTags(),
    client.listRunning(),
  ]);
  const { modelDigest: tagDigest } = resolveInstalledPinnedModel(tags);
  const psMatches = running.filter((item) => {
    return _matchesPinnedModel(item.name);
  });
  const psEntry = psMatches[0];
  if (psEntry !== undefined) {
    if (psEntry.digest === undefined) {
      throw new Error(
        `Loaded pinned model ${PINNED_MODEL_ID} digest missing from Ollama /api/ps.`,
      );
    }
    const psDigest = _normalizeModelDigest(psEntry.digest);
    if (psDigest !== tagDigest) {
      throw new Error("Ollama /api/ps digest disagrees with /api/tags digest.");
    }
    if (
      psMatches.some((item) => {
        return (
          item.digest === undefined ||
          _normalizeModelDigest(item.digest) !== tagDigest ||
          item.contextLength !== psEntry.contextLength
        );
      })
    ) {
      throw new Error(
        "Conflicting loaded entries for pinned model in Ollama /api/ps.",
      );
    }
  }
  return { modelDigest: tagDigest, activeContext: psEntry?.contextLength };
}

/**
 * Observes the pinned model digest and loaded active context length from local
 * Ollama `/api/tags` and `/api/ps`.
 *
 * @param upstream Local Ollama origin URL.
 * @returns Normalized `modelDigest` and loaded `activeContext`.
 */
export async function observeLoadedModelMetadata(
  upstream: URL = DEFAULT_UPSTREAM,
): Promise<LoadedModelMetadata> {
  const installed = await observeInstalledModelMetadata(upstream);
  if (installed.activeContext === undefined) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} is not loaded with active context_length in Ollama /api/ps.`,
    );
  }
  return {
    modelDigest: installed.modelDigest,
    activeContext: installed.activeContext,
  };
}

/**
 * Pre-checks installed local Ollama model digest via `/api/tags` and fails
 * early on active context mismatch only if `/api/ps` already lists the model.
 *
 * @param options Optional upstream URL and expected digest/context pins.
 * @returns Observed `InstalledModelMetadata` (allowing cold `/api/ps`).
 */
export async function assertExpectedModelPrecheck(
  options: Readonly<AssertExpectedLoadedModelOptions> = {},
): Promise<InstalledModelMetadata> {
  const expectedDigest =
    options.expectedModelDigest ?? DEFAULT_EXPECTED_MODEL_DIGEST;
  const expectedContext =
    options.expectedActiveContext ?? DEFAULT_EXPECTED_ACTIVE_CONTEXT;
  const observed = await observeInstalledModelMetadata(options.upstream);
  if (observed.modelDigest !== expectedDigest) {
    throw new Error(
      `L2 model digest mismatch: expected ${expectedDigest}, got ${observed.modelDigest}.`,
    );
  }
  if (
    observed.activeContext !== undefined &&
    observed.activeContext !== expectedContext
  ) {
    throw new Error(
      `L2 active context mismatch: expected ${expectedContext}, got ${observed.activeContext}.`,
    );
  }
  return observed;
}

/**
 * Verifies local Ollama has the exact expected model digest and active context
 * loaded after live calibration probes.
 *
 * @param options Optional upstream URL and expected digest/context pins.
 * @returns Verified `LoadedModelMetadata`.
 */
export async function assertExpectedLoadedModel(
  options: Readonly<AssertExpectedLoadedModelOptions> = {},
): Promise<LoadedModelMetadata> {
  const expectedDigest =
    options.expectedModelDigest ?? DEFAULT_EXPECTED_MODEL_DIGEST;
  const expectedContext =
    options.expectedActiveContext ?? DEFAULT_EXPECTED_ACTIVE_CONTEXT;
  const observed = await observeLoadedModelMetadata(options.upstream);
  if (observed.modelDigest !== expectedDigest) {
    throw new Error(
      `L2 model digest mismatch: expected ${expectedDigest}, got ${observed.modelDigest}.`,
    );
  }
  if (observed.activeContext !== expectedContext) {
    throw new Error(
      `L2 active context mismatch: expected ${expectedContext}, got ${observed.activeContext}.`,
    );
  }
  return observed;
}

/**
 * Validates an `observe.jsonl` log using Zod, returning `true` only when
 * `observe.mjs` loaded (`ready` event), every line is valid JSON, and zero
 * blocked outbound connection records occurred.
 *
 * @param logText UTF-8 text of `observe.jsonl`.
 * @returns `true` iff local-only routing was proven with zero blocked calls.
 */
export function verifyObserveLogLocalRoutes(logText: string): boolean {
  const lines = logText
    .split("\n")
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== "";
    });
  if (lines.length === 0) {
    return false;
  }
  let sawReady = false;
  let sawBlocked = false;
  let sawMalformed = false;
  lines.forEach((line) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      sawMalformed = true;
      return;
    }
    const parsed = OBSERVE_LOG_RECORD_SCHEMA.safeParse(parsedJson);
    if (!parsed.success) {
      sawMalformed = true;
      return;
    }
    if (parsed.data.kind === "ready") {
      sawReady = true;
    }
    if (parsed.data.kind === "connection" && parsed.data.blocked === true) {
      sawBlocked = true;
    }
  });
  return sawReady && !sawBlocked && !sawMalformed;
}

/** Builds `--import` URL for `observe.mjs` routing Ollama to `relayPort`. */
function _buildRelayRedirectImport(
  root: string,
  probeDir: string,
  relayPort: number,
): string {
  const observePath = join(
    root,
    "scripts",
    "magpie-eval",
    "launchProbe",
    "observe.mjs",
  );
  const observeHref = pathToFileURL(observePath).href;
  const cfg = {
    logPath: join(probeDir, "observe.jsonl"),
    watchPrefixes: [],
    fakePort: relayPort,
    observeHref,
    role: "wrapper",
  };
  const url = new URL(observeHref);
  url.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(cfg), "utf8").toString("base64url"),
  );
  return url.href;
}

/** Builds argv and sterile env for spawning an unmodified L2 control arm. */
function _buildArmControlProcessSpec(
  options: Readonly<ArmControlProcessSpecOptions>,
): { argv: string[]; env: Record<string, string> } {
  const entry =
    options.arm === "bare-pi"
      ? join(options.root, "scripts", "magpie-eval", "barePi", "main.ts")
      : join(options.root, "birds", "magpie-legacy", "src", "main.ts");
  const armArgs =
    options.arm === "bare-pi" ? [] : ["--mode", "json", "--print"];
  const relayPort = Number(options.relayUrl.port || "11434");
  const importArgs = [
    "--import",
    _buildRelayRedirectImport(options.root, options.probeDir, relayPort),
  ];
  const env = buildSterileArmEnv({
    arm: options.arm,
    home: options.homeDir,
    path: options.path ?? EVAL_PATH,
  });
  return { argv: [...importArgs, entry, ...armArgs], env };
}

/** Terminates a child via `SIGTERM`, escalating to `SIGKILL` after grace. */
function _terminateControlChild(child: ChildProcess): NodeJS.Timeout {
  child.kill("SIGTERM");
  const escalation = setTimeout(() => {
    child.kill("SIGKILL");
  }, KILL_GRACE_MS);
  escalation.unref();
  return escalation;
}

/** Creates bounded timeout and kill escalation controls for a child process. */
function _createChildGuard(
  child: ChildProcess,
  timeoutMs: number,
): {
  stopChild: () => void;
  clearTimers: () => void;
  didTimeout: () => boolean;
} {
  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  const stopChild = (): void => {
    if (killTimer === undefined) {
      killTimer = _terminateControlChild(child);
    }
  };
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    stopChild();
  }, timeoutMs);
  timeoutHandle.unref();
  return {
    stopChild,
    clearTimers: () => {
      clearTimeout(timeoutHandle);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
    },
    didTimeout: () => {
      return timedOut;
    },
  };
}

/** Attaches bounded timeout, stdout cap, and close handlers to `child`. */
function _collectControlChildResult(
  child: ChildProcess,
  options: Readonly<{
    prompt: string;
    timeoutMs: number;
    maxStdoutBytes: number;
  }>,
): Promise<SpawnedArmControlResult> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutExceeded = false;
    const guard = _createChildGuard(child, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutExceeded) {
        return;
      }
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > options.maxStdoutBytes) {
        stdoutExceeded = true;
        guard.stopChild();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.resume();
    child.once("error", (error) => {
      guard.clearTimers();
      reject(error);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(Buffer.from(options.prompt, "utf8"));
    child.once("close", (code, signal) => {
      guard.clearTimers();
      resolvePromise({
        exitCode: code,
        signal,
        timedOut: guard.didTimeout(),
        stdoutExceeded,
        stdoutLines: Buffer.concat(chunks).toString("utf8").split("\n"),
      });
    });
  });
}

/** Spawns an unmodified arm wrapper with bounded timeout and stdout cap. */
function _spawnArmControlChild(
  options: Readonly<SpawnArmControlChildOptions>,
): Promise<SpawnedArmControlResult> {
  const { argv, env } = _buildArmControlProcessSpec(options);
  const child = spawn(process.execPath, argv, {
    cwd: options.cwd,
    env: { ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  return _collectControlChildResult(child, {
    prompt: options.prompt,
    timeoutMs: options.timeoutMs,
    maxStdoutBytes: options.maxStdoutBytes,
  });
}

/** Extracts text snippets from a Zod-validated pi `tool_execution_end`. */
function _extractToolResultText(result: unknown): string {
  const parsed = PI_TOOL_RESULT_SCHEMA.safeParse(result);
  if (!parsed.success) {
    return "";
  }
  if (typeof parsed.data === "string") {
    return parsed.data;
  }
  return (parsed.data.content ?? [])
    .map((part) => {
      return part.text ?? "";
    })
    .join("\n");
}

/** Checks Zod-validated pi JSONL lines for on-disk `vcc_recall` success. */
function _didObserveSuccessfulVccRecall(lines: readonly string[]): boolean {
  const recallIds = new Set<string>();
  let verified = false;
  lines.forEach((rawLine) => {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return;
    }
    const checked = PI_JSONL_EVENT_SCHEMA.safeParse(parsedJson);
    if (!checked.success) {
      return;
    }
    const event = checked.data;
    const callId = event.toolCallId ?? "";
    if (
      event.type === "tool_execution_start" &&
      event.toolName === "vcc_recall" &&
      callId !== ""
    ) {
      recallIds.add(callId);
      return;
    }
    if (
      event.type === "tool_execution_end" &&
      (event.toolName === "vcc_recall" || recallIds.has(callId)) &&
      event.isError !== true
    ) {
      const text = _extractToolResultText(event.result);
      if (text.trim() !== "" && !text.includes("No session file available.")) {
        verified = true;
      }
    }
  });
  return verified;
}

/** Recursively checks whether `dirPath` holds a non-empty `.jsonl` file. */
async function _hasNonEmptySessionJsonl(dirPath: string): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  const flags = await Promise.all(
    entries.map(async (entry) => {
      const full = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        return false;
      }
      if (entry.isDirectory()) {
        return _hasNonEmptySessionJsonl(full);
      }
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const stats = await lstat(full);
        return stats.size > 0;
      }
      return false;
    }),
  );
  return flags.some(Boolean);
}

/** Starts a relay bound to `meter` for one disposable L2 control arm run. */
function _startL2ControlRelay(
  options: Readonly<StartL2ControlRelayOptions>,
): ReturnType<typeof startRelay> {
  return startRelay({
    upstream: options.upstream,
    arm: options.arm,
    root: options.root,
    packageDir: options.packageDir,
    cwd: options.cwd,
    begin: () => {},
    observe: () => {},
    onRequestStart: (event) => {
      options.meter.onRequestStart(event);
    },
    onRequestBytes: (event) => {
      options.meter.onRequestBytes(event);
    },
    onRequestEnd: (event) => {
      options.meter.onRequestEnd(event);
    },
  });
}

/** Reads `observe.jsonl` inside `probeDir` and verifies local-only routes. */
async function _readAndVerifyProbeRoutes(probeDir: string): Promise<boolean> {
  try {
    const rawLog = await readFile(join(probeDir, "observe.jsonl"), "utf8");
    return verifyObserveLogLocalRoutes(rawLog);
  } catch {
    return false;
  }
}

/** Returns true iff child exited cleanly with complete meter coverage. */
function _isCleanControlExecution(
  child: Readonly<SpawnedArmControlResult>,
  coverage: string,
): boolean {
  return (
    child.exitCode === 0 &&
    child.signal === null &&
    !child.timedOut &&
    !child.stdoutExceeded &&
    coverage === "complete"
  );
}

/** Narrows a Node child exit signal to an allowlisted meter signal. */
function _toMeterSignal(
  signal: NodeJS.Signals | null,
): ProcessExitInfo["signal"] {
  if (
    signal === "SIGABRT" ||
    signal === "SIGHUP" ||
    signal === "SIGINT" ||
    signal === "SIGKILL" ||
    signal === "SIGTERM"
  ) {
    return signal;
  }
  return null;
}

/** Reconciles meter telemetry, route log, edited file, and recall outcome. */
async function _evaluateArmControlOutcome(
  options: Readonly<EvaluateArmControlOutcomeOptions>,
): Promise<ArmControlOutcome> {
  options.child.stdoutLines.forEach((line) => {
    options.meter.event(line);
  });
  options.meter.recordProcessExit({
    exitCode: options.child.exitCode,
    signal: _toMeterSignal(options.child.signal),
    supervisorTimeout: options.child.timedOut,
    nativeTimeout: false,
    stopConfirmed: !options.child.timedOut && !options.child.stdoutExceeded,
  });
  const execution = options.meter.finish();
  const [noteAfter, sessionOnDisk, localRoutesOnly] = await Promise.all([
    readFile(join(options.cwd, CONTROL_NOTE_FILE), "utf8"),
    _hasNonEmptySessionJsonl(join(options.homeDir, "agent", "sessions")),
    _readAndVerifyProbeRoutes(options.probeDir),
  ]);
  const clean = _isCleanControlExecution(options.child, execution.coverage);
  const fileEdited =
    clean &&
    noteAfter.includes(CONTROL_NOTE_EXPECTED) &&
    !noteAfter.includes("STATUS=PENDING");
  return {
    editEvents:
      fileEdited && execution.editEvents.status === "observed"
        ? execution.editEvents.value
        : 0,
    callStarts:
      fileEdited && execution.callStarts.status === "observed"
        ? execution.callStarts.value
        : 0,
    recallVerified:
      clean &&
      options.arm === "magpie-legacy" &&
      sessionOnDisk &&
      _didObserveSuccessfulVccRecall(options.child.stdoutLines),
    sessionOnDisk,
    localRoutesOnly,
  };
}

/** Creates a fresh private disposable workspace seeded with `note.txt`. */
async function _createDisposableControlWorkspace(arm: Arm): Promise<{
  probeDir: string;
  homeDir: string;
  cwd: string;
  packageDir: string;
}> {
  const probeDir = await realpath(
    await mkdtemp(join(tmpdir(), `magpie-l2-${arm}-`)),
  );
  const homeDir = join(probeDir, "home");
  const cwd = join(probeDir, "app");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await writeFile(join(cwd, CONTROL_NOTE_FILE), CONTROL_NOTE_INITIAL, {
    flag: "wx",
    mode: 0o600,
  });
  return {
    probeDir,
    homeDir,
    cwd,
    packageDir: join(homeDir, "launch", "package"),
  };
}

/** Evaluates one arm's disposable edit/tool/recall run against local relay. */
async function _runDisposableArmControl(
  options: Readonly<DisposableArmControlOptions>,
): Promise<ArmControlOutcome> {
  const workspace = await _createDisposableControlWorkspace(options.arm);
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  try {
    const meter = createMeter(options.arm, {
      packageDir: workspace.packageDir,
      cwd: workspace.cwd,
    });
    relay = await _startL2ControlRelay({
      upstream: options.upstream,
      arm: options.arm,
      root: options.root,
      packageDir: workspace.packageDir,
      cwd: workspace.cwd,
      meter,
    });
    const child = await _spawnArmControlChild({
      ...options,
      probeDir: workspace.probeDir,
      homeDir: workspace.homeDir,
      cwd: workspace.cwd,
      relayUrl: relay.url!,
    });
    await relay.drain();
    return await _evaluateArmControlOutcome({
      arm: options.arm,
      probeDir: workspace.probeDir,
      cwd: workspace.cwd,
      homeDir: workspace.homeDir,
      child,
      meter,
    });
  } finally {
    await relay?.close();
    await rm(workspace.probeDir, { recursive: true, force: true });
  }
}

/** Assembles `L2ControlVerification` from arm outcomes and model metadata. */
function _buildL2ControlVerification(
  bare: Readonly<ArmControlOutcome>,
  legacy: Readonly<ArmControlOutcome>,
  metadata: Readonly<LoadedModelMetadata>,
): L2ControlVerification {
  return {
    modelDigest: metadata.modelDigest,
    activeContext: metadata.activeContext,
    localRoutesOnly: bare.localRoutesOnly && legacy.localRoutesOnly,
    bareEditToolCall: {
      editEvents: bare.editEvents,
      callStarts: bare.callStarts,
    },
    legacyEditToolCall: {
      editEvents: legacy.editEvents,
      callStarts: legacy.callStarts,
    },
    legacyRecallVerified: legacy.recallVerified,
    legacySessionOnDisk: legacy.sessionOnDisk,
  };
}

/**
 * Executes live L2 calibration controls strictly excluded from scored rows:
 * pre-checks installed `/api/tags` digest (rejecting mismatched `/api/ps` only
 * when already loaded, allowing cold Ollama before probes), enforces local-only
 * routes via `observe.jsonl`, verifies disposable edit/tool calls on both arms
 * and on-disk `vcc_recall` on `magpie-legacy`, and enforces mandatory `/api/ps`
 * residency with exact model digest and `131072` active context after probing.
 *
 * @param options Optional repo root, upstream URL, PATH, and resource limits.
 * @returns Observed `L2ControlVerification` for `calibrate()`.
 */
export async function runLiveL2Controls(
  options: Readonly<RunLiveL2ControlsOptions> = {},
): Promise<L2ControlVerification> {
  const root = await realpath(options.root ?? DEFAULT_REPO_ROOT);
  const upstream = options.upstream ?? DEFAULT_UPSTREAM;
  const shared = {
    root,
    upstream,
    path: options.path,
    timeoutMs: options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
    maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
  };
  await resolveLocalUpstream(upstream);
  await assertExpectedModelPrecheck({
    upstream,
    expectedModelDigest: options.expectedModelDigest,
    expectedActiveContext: options.expectedActiveContext,
  });
  const bare = await _runDisposableArmControl({
    ...shared,
    arm: "bare-pi",
    prompt: BARE_EDIT_PROMPT,
  });
  const legacy = await _runDisposableArmControl({
    ...shared,
    arm: "magpie-legacy",
    prompt: LEGACY_EDIT_AND_RECALL_PROMPT,
  });
  const metadata = await assertExpectedLoadedModel({
    upstream,
    expectedModelDigest: options.expectedModelDigest,
    expectedActiveContext: options.expectedActiveContext,
  });
  return _buildL2ControlVerification(bare, legacy, metadata);
}
