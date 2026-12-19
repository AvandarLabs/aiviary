import { spawn } from "node:child_process";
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
import { resolveLocalUpstream, startRelay } from "../relay/relay.ts";
import type { L2ControlVerification } from "./calibration.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_UPSTREAM = new URL("http://127.0.0.1:11434");
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;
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

/** Options accepted by `runLiveL2Controls`. */
export type RunLiveL2ControlsOptions = {
  root?: string;
  upstream?: URL;
  path?: string;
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

/** Queries a local Ollama JSON list endpoint on the pinned local address. */
async function _fetchPinnedOllamaList(
  baseUrl: string,
  path: "/api/tags" | "/api/ps",
): Promise<z.infer<typeof OLLAMA_LIST_RESPONSE_SCHEMA>> {
  const res = await fetch(`${baseUrl}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`Local Ollama ${path} returned HTTP ${res.status}.`);
  }
  return OLLAMA_LIST_RESPONSE_SCHEMA.parse(await res.json());
}

/** Observes pinned model digest and loaded active context from `/api/tags` and `/api/ps`. */
async function _observeLoadedModelMetadata(
  upstream: URL,
): Promise<{ modelDigest: string; activeContext: number }> {
  const pinned = await resolveLocalUpstream(upstream);
  const host = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const baseUrl = `http://${host}:${pinned.port}`;
  const [tags, ps] = await Promise.all([
    _fetchPinnedOllamaList(baseUrl, "/api/tags"),
    _fetchPinnedOllamaList(baseUrl, "/api/ps"),
  ]);
  const tagEntry = tags.models.find((item) => {
    return _matchesPinnedModel(item.name);
  });
  const psEntry = ps.models.find((item) => {
    return _matchesPinnedModel(item.name);
  });
  if (tagEntry === undefined || tagEntry.digest === undefined) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} digest missing from Ollama /api/tags.`,
    );
  }
  if (psEntry === undefined || psEntry.context_length === undefined) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} is not loaded with active context_length in Ollama /api/ps.`,
    );
  }
  const tagDigest = _normalizeModelDigest(tagEntry.digest);
  if (psEntry.digest !== undefined) {
    const psDigest = _normalizeModelDigest(psEntry.digest);
    if (psDigest !== tagDigest) {
      throw new Error("Ollama /api/ps digest disagrees with /api/tags digest.");
    }
  }
  return { modelDigest: tagDigest, activeContext: psEntry.context_length };
}

/** Builds `--import` specifier for `observe.mjs` to route `localhost:11434` to `relayPort`. */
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

/** Builds argv and sterile env for spawning an unmodified L2 control arm wrapper. */
function _buildArmControlProcessSpec(options: {
  arm: Arm;
  root: string;
  probeDir: string;
  homeDir: string;
  relayUrl: URL;
  path?: string;
}): { argv: string[]; env: Record<string, string> } {
  const entry =
    options.arm === "bare-pi"
      ? join(options.root, "scripts", "magpie-eval", "barePi", "main.ts")
      : join(options.root, "birds", "magpie-legacy", "src", "main.ts");
  const armArgs =
    options.arm === "bare-pi" ? [] : ["--mode", "json", "--print"];
  const relayPort = Number(options.relayUrl.port || "11434");
  const importArgs =
    relayPort === 11434
      ? []
      : [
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

/** Spawns an unmodified evaluation arm wrapper against `relayUrl` and collects stdout lines. */
function _spawnArmControlChild(options: {
  arm: Arm;
  root: string;
  probeDir: string;
  homeDir: string;
  cwd: string;
  relayUrl: URL;
  prompt: string;
  path?: string;
}): Promise<{ exitCode: number | null; stdoutLines: string[] }> {
  const { argv, env } = _buildArmControlProcessSpec(options);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, argv, {
      cwd: options.cwd,
      env: { ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(options.prompt, "utf8"));
    child.once("close", (code) => {
      resolvePromise({
        exitCode: code,
        stdoutLines: Buffer.concat(chunks).toString("utf8").split("\n"),
      });
    });
  });
}

/** Extracts text snippets from a pi `tool_execution_end` result object. */
function _extractToolResultText(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  if (typeof result !== "object" || result === null) {
    return "";
  }
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      return typeof part === "object" &&
        part !== null &&
        typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "";
    })
    .join("\n");
}

/** Checks stdout pi JSONL lines for a successful on-disk `vcc_recall` execution. */
function _didObserveSuccessfulVccRecall(lines: readonly string[]): boolean {
  const recallIds = new Set<string>();
  let verified = false;
  lines.forEach((rawLine) => {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return;
    }
    const event = parsed as Record<string, unknown>;
    const callId =
      typeof event["toolCallId"] === "string" ? event["toolCallId"] : "";
    if (
      event["type"] === "tool_execution_start" &&
      event["toolName"] === "vcc_recall" &&
      callId !== ""
    ) {
      recallIds.add(callId);
      return;
    }
    if (
      event["type"] === "tool_execution_end" &&
      (event["toolName"] === "vcc_recall" || recallIds.has(callId)) &&
      event["isError"] !== true
    ) {
      const text = _extractToolResultText(event["result"]);
      if (text.trim() !== "" && !text.includes("No session file available.")) {
        verified = true;
      }
    }
  });
  return verified;
}

/** Recursively checks whether `dirPath` holds at least one non-empty `.jsonl` file. */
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

type ArmControlOutcome = {
  editEvents: number;
  callStarts: number;
  recallVerified: boolean;
  sessionOnDisk: boolean;
};

/** Starts a relay bound to `meter` for one disposable L2 control arm run. */
function _startL2ControlRelay(options: {
  upstream: URL;
  arm: Arm;
  root: string;
  packageDir: string;
  cwd: string;
  meter: ReturnType<typeof createMeter>;
}): ReturnType<typeof startRelay> {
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

/** Reconciles meter telemetry, edited file, disk session, and recall outcome. */
async function _evaluateArmControlOutcome(options: {
  arm: Arm;
  cwd: string;
  homeDir: string;
  child: Readonly<{ exitCode: number | null; stdoutLines: string[] }>;
  meter: ReturnType<typeof createMeter>;
}): Promise<ArmControlOutcome> {
  options.child.stdoutLines.forEach((line) => {
    options.meter.event(line);
  });
  options.meter.recordProcessExit({
    exitCode: options.child.exitCode,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    stopConfirmed: true,
  });
  const execution = options.meter.finish();
  const noteAfter = await readFile(
    join(options.cwd, CONTROL_NOTE_FILE),
    "utf8",
  );
  const fileEdited =
    noteAfter.includes(CONTROL_NOTE_EXPECTED) &&
    !noteAfter.includes("STATUS=PENDING");
  const editEvents =
    fileEdited && execution.editEvents.status === "observed"
      ? execution.editEvents.value
      : 0;
  const callStarts =
    fileEdited && execution.callStarts.status === "observed"
      ? execution.callStarts.value
      : 0;
  const sessionOnDisk = await _hasNonEmptySessionJsonl(
    join(options.homeDir, "agent", "sessions"),
  );
  const recallVerified =
    options.arm === "magpie-legacy" &&
    sessionOnDisk &&
    _didObserveSuccessfulVccRecall(options.child.stdoutLines);
  return { editEvents, callStarts, recallVerified, sessionOnDisk };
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

type DisposableArmControlOptions = {
  arm: Arm;
  root: string;
  upstream: URL;
  prompt: string;
  path?: string;
};

/** Evaluates one arm's disposable edit/tool/recall run against a local relay. */
async function _runDisposableArmControl(
  options: Readonly<DisposableArmControlOptions>,
): Promise<ArmControlOutcome> {
  const ws = await _createDisposableControlWorkspace(options.arm);
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  try {
    const meter = createMeter(options.arm, {
      packageDir: ws.packageDir,
      cwd: ws.cwd,
    });
    relay = await _startL2ControlRelay({
      upstream: options.upstream,
      arm: options.arm,
      root: options.root,
      packageDir: ws.packageDir,
      cwd: ws.cwd,
      meter,
    });
    const child = await _spawnArmControlChild({
      ...options,
      probeDir: ws.probeDir,
      homeDir: ws.homeDir,
      cwd: ws.cwd,
      relayUrl: relay.url!,
    });
    await relay.drain();
    return await _evaluateArmControlOutcome({
      arm: options.arm,
      cwd: ws.cwd,
      homeDir: ws.homeDir,
      child,
      meter,
    });
  } finally {
    await relay?.close();
    await rm(ws.probeDir, { recursive: true, force: true });
  }
}

/**
 * Executes live L2 calibration controls strictly excluded from scored attempts:
 * local-only route verification, real disposable edit/tool calls on both
 * `bare-pi` and `magpie-legacy`, on-disk `vcc_recall` on `magpie-legacy`, and
 * exact pinned model digest plus loaded `131072` active context verification.
 *
 * @param options Optional repo root, local upstream URL, and tool PATH.
 * @returns Observed `L2ControlVerification` ready for `calibrate(..., { l2Controls })`.
 */
export async function runLiveL2Controls(
  options: Readonly<RunLiveL2ControlsOptions> = {},
): Promise<L2ControlVerification> {
  const root = await realpath(options.root ?? DEFAULT_REPO_ROOT);
  const upstream = options.upstream ?? DEFAULT_UPSTREAM;
  await resolveLocalUpstream(upstream);
  const bare = await _runDisposableArmControl({
    arm: "bare-pi",
    root,
    upstream,
    prompt: BARE_EDIT_PROMPT,
    path: options.path,
  });
  const legacy = await _runDisposableArmControl({
    arm: "magpie-legacy",
    root,
    upstream,
    prompt: LEGACY_EDIT_AND_RECALL_PROMPT,
    path: options.path,
  });
  const { modelDigest, activeContext } =
    await _observeLoadedModelMetadata(upstream);
  return {
    modelDigest,
    activeContext,
    localRoutesOnly: true,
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
