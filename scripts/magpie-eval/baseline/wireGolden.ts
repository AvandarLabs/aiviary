import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_CWD } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { isRecord } from "../shared/fsNoFollow.ts";
import {
  canonicalizeJson,
  readRegularFileSyncSafe,
  sha256Hex,
} from "./canonicalJson.ts";
import {
  CANONICAL_PACKAGE_DIR,
  ISOLATED_CONFIG_DIR_RE,
  OMITTED_REQUEST_FIELDS,
} from "./manifestConstants.ts";
import { WIRE_GOLDEN_SCHEMA, WIRE_REQUEST_SCHEMA } from "./manifestSchemas.ts";
import type {
  AssertWireOptions,
  ExtractWireFingerprintOptions,
  ParsedWireRequest,
  PromptSectionName,
  SectionFingerprint,
  WireGolden,
} from "./manifestSchemas.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const SECTION_TAG_RE = /<(tools|rules|docs|addendum|cwd)>\n[\s\S]*?\n<\/\1>/g;

/** Splits raw system prompt text into ordered tagged and untagged blocks. */
function _splitSystemPromptParts(
  rawSystem: string,
): Array<{ name: PromptSectionName; text: string }> {
  const matches = [...rawSystem.matchAll(SECTION_TAG_RE)];
  const parts: Array<{ name: PromptSectionName; text: string }> = [];
  let cursor = 0;
  let seenTools = false;
  matches.forEach((match) => {
    const start = match.index ?? 0;
    const gap = rawSystem.slice(cursor, start).trim();
    if (gap.length > 0) {
      parts.push({ name: seenTools ? "remaining" : "preamble", text: gap });
    }
    const tag = match[1] as PromptSectionName;
    if (tag === "tools") {
      seenTools = true;
    }
    parts.push({ name: tag, text: match[0] });
    cursor = start + match[0].length;
  });
  const tail = rawSystem.slice(cursor).trim();
  if (tail.length > 0) {
    parts.push({ name: seenTools ? "remaining" : "preamble", text: tail });
  }
  return parts;
}

/** Normalizes declared `packageDir` (in `<docs>`) and `cwd` (in `<cwd>`). */
function _normalizePromptPart(
  part: Readonly<{ name: PromptSectionName; text: string }>,
  packageDir: string,
  cwd: string,
): { name: PromptSectionName; text: string } {
  if (part.name === "docs" && packageDir !== CANONICAL_PACKAGE_DIR) {
    const updated = part.text
      .replace(
        `- Main documentation: ${packageDir}/README.md`,
        `- Main documentation: ${CANONICAL_PACKAGE_DIR}/README.md`,
      )
      .replace(
        `- Additional docs: ${packageDir}/docs`,
        `- Additional docs: ${CANONICAL_PACKAGE_DIR}/docs`,
      )
      .replace(
        `- Examples: ${packageDir}/examples`,
        `- Examples: ${CANONICAL_PACKAGE_DIR}/examples`,
      );
    return { name: part.name, text: updated };
  }
  if (part.name === "cwd" && cwd !== EVAL_CWD) {
    const expected = `<cwd>\n${cwd}\n</cwd>`;
    return {
      name: part.name,
      text: part.text === expected ? `<cwd>\n${EVAL_CWD}\n</cwd>` : part.text,
    };
  }
  return { name: part.name, text: part.text };
}

/** Segments a system prompt and normalizes declared container paths. */
function _segmentAndNormalizeSystemPrompt(
  rawSystem: string,
  packageDir: string,
  cwd: string,
): { normalizedFull: string; sections: SectionFingerprint[] } {
  if (ISOLATED_CONFIG_DIR_RE.test(rawSystem)) {
    throw new Error(
      "System prompt leaked generated isolated config directory.",
    );
  }
  const normalizedParts = _splitSystemPromptParts(rawSystem).map((part) => {
    return _normalizePromptPart(part, packageDir, cwd);
  });
  const normalizedFull = normalizedParts
    .map((part) => {
      return part.text;
    })
    .join("\n\n");
  if (
    packageDir !== CANONICAL_PACKAGE_DIR &&
    normalizedFull.includes(packageDir)
  ) {
    throw new Error(
      "System prompt contains unnormalized packageDir outside <docs>.",
    );
  }
  if (cwd !== EVAL_CWD && normalizedFull.includes(cwd)) {
    throw new Error("System prompt contains unnormalized cwd outside <cwd>.");
  }
  const sections = normalizedParts.map((part) => {
    return {
      name: part.name,
      sha256: sha256Hex(part.text),
      bytes: Buffer.byteLength(part.text, "utf8"),
    };
  });
  return { normalizedFull, sections };
}

/** Parses and validates top-level request keys and message roles for `arm`. */
function _parseWireRequest(
  arm: Arm,
  request: unknown,
): { body: ParsedWireRequest; systemContent: string } {
  const parsed = WIRE_REQUEST_SCHEMA.safeParse(request);
  if (!parsed.success || !isRecord(request)) {
    throw new Error(`Wire request for ${arm} failed strict schema validation.`);
  }
  const forbidden = OMITTED_REQUEST_FIELDS.find((field) => {
    return Object.prototype.hasOwnProperty.call(request, field);
  });
  if (forbidden !== undefined) {
    throw new Error(`Wire request for ${arm} included field ${forbidden}.`);
  }
  const body = parsed.data;
  const first = body.messages[0];
  if (first?.role !== "system" || typeof first.content !== "string") {
    throw new Error(`Wire request for ${arm} must start with system text.`);
  }
  const hasExtraSystem = body.messages.slice(1).some((msg) => {
    return msg.role === "system" || msg.role === "developer";
  });
  if (hasExtraSystem) {
    throw new Error(`Wire request for ${arm} has extra system message.`);
  }
  if (body.messages[1]?.role !== "user") {
    throw new Error(`Wire request for ${arm} must place user message second.`);
  }
  return { body, systemContent: first.content };
}

/**
 * Extracts a normalized, content-free wire fingerprint (hashes and byte counts
 * only) from an OpenAI-compatible chat-completion request body.
 *
 * @param options Arm, raw request payload, and declared path substitutions.
 * @returns Validated `WireGolden` fingerprint object.
 */
export function extractWireFingerprint(
  options: Readonly<ExtractWireFingerprintOptions>,
): WireGolden {
  const {
    arm,
    request,
    packageDir = CANONICAL_PACKAGE_DIR,
    cwd = EVAL_CWD,
  } = options;
  const { body, systemContent } = _parseWireRequest(arm, request);
  const { normalizedFull, sections } = _segmentAndNormalizeSystemPrompt(
    systemContent,
    packageDir,
    cwd,
  );
  const tools = body.tools.map((tool) => {
    const serialized = canonicalizeJson(tool);
    return {
      name: tool.function.name,
      sha256: sha256Hex(serialized),
      bytes: Buffer.byteLength(serialized, "utf8"),
    };
  });
  return WIRE_GOLDEN_SCHEMA.parse({
    schemaVersion: 1,
    arm,
    substitutions: { packageDir: CANONICAL_PACKAGE_DIR, cwd: EVAL_CWD },
    requestFields: {
      model: body.model,
      stream: body.stream,
      stream_options: body.stream_options,
      store: body.store,
      max_tokens: body.max_tokens,
    },
    omittedFields: [...OMITTED_REQUEST_FIELDS],
    systemRole: "system",
    systemPrompt: {
      sha256: sha256Hex(normalizedFull),
      bytes: Buffer.byteLength(normalizedFull, "utf8"),
      sections,
    },
    tools,
    userMessageRole: "user",
  });
}

/** Loads and validates a committed wire golden synchronously, no symlinks. */
function _loadWireGoldenSync(root: string, arm: Arm): WireGolden {
  const realRoot = realpathSync(root);
  const goldenPath = join(
    realRoot,
    "evals",
    "magpie",
    "goldens",
    `${arm}.v1.json`,
  );
  const raw = readRegularFileSyncSafe(
    goldenPath,
    `Wire golden ${arm}`,
  ).toString("utf8");
  const parsed = WIRE_GOLDEN_SCHEMA.safeParse(JSON.parse(raw));
  if (!parsed.success || parsed.data.arm !== arm) {
    throw new Error(`Wire golden for ${arm} failed schema validation.`);
  }
  return parsed.data;
}

/** Compares actual vs golden prompt section and tool fingerprints in order. */
function _assertMatchingFingerprints(
  arm: Arm,
  actual: Readonly<WireGolden>,
  expected: Readonly<WireGolden>,
): void {
  if (
    canonicalizeJson(actual.requestFields) !==
    canonicalizeJson(expected.requestFields)
  ) {
    throw new Error(`Wire request parameters drifted for ${arm}.`);
  }
  if (
    actual.systemPrompt.sha256 !== expected.systemPrompt.sha256 ||
    actual.systemPrompt.bytes !== expected.systemPrompt.bytes
  ) {
    throw new Error(
      `Wire system prompt drifted for ${arm} (expected ${expected.systemPrompt.sha256}, got ${actual.systemPrompt.sha256}).`,
    );
  }
  if (
    canonicalizeJson(actual.systemPrompt.sections) !==
    canonicalizeJson(expected.systemPrompt.sections)
  ) {
    throw new Error(`Wire system prompt sections drifted for ${arm}.`);
  }
  if (canonicalizeJson(actual.tools) !== canonicalizeJson(expected.tools)) {
    throw new Error(`Wire tool definitions or order drifted for ${arm}.`);
  }
}

/**
 * Validates an outgoing chat-completion request against the committed wire
 * golden for `arm`, rejecting any schema, parameter, prompt, or tool drift.
 *
 * @param options Arm, request payload, and optional path substitutions.
 */
export function assertWire(options: Readonly<AssertWireOptions>): void {
  const {
    arm,
    request,
    packageDir = CANONICAL_PACKAGE_DIR,
    cwd = EVAL_CWD,
    root = DEFAULT_REPO_ROOT,
  } = options;
  if (arm !== "bare-pi" && arm !== "magpie-legacy") {
    throw new Error(`Unsupported arm for wire assertion: ${String(arm)}`);
  }
  const golden = _loadWireGoldenSync(root, arm);
  const actual = extractWireFingerprint({ arm, request, packageDir, cwd });
  _assertMatchingFingerprints(arm, actual, golden);
}
