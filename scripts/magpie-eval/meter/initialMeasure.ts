import {
  canonicalizeJson,
  extractWireFingerprint,
  OMITTED_REQUEST_FIELDS,
  sha256Hex,
} from "../baseline/baseline.ts";
import { parseStrictUniqueJson } from "../relay/relay.ts";
import { isRecord } from "../shared/fsNoFollow.ts";
import { TOOL_NAME_SCHEMA } from "./meterTypes.ts";
import type { InitialInput, MeasureInitialOptions } from "./meterTypes.ts";

/** Measures UTF-8 byte length of the first user message without keeping it. */
function _measureTaskBytes(request: unknown): number {
  if (!isRecord(request)) {
    throw new Error("Initial request must be a JSON object.");
  }
  const messages = request["messages"];
  if (!Array.isArray(messages) || messages.length < 2) {
    throw new Error("Initial request must contain system and user messages.");
  }
  const userMessage = messages[1];
  if (!isRecord(userMessage) || userMessage["role"] !== "user") {
    throw new Error("Initial request second message must be user role.");
  }
  const content = userMessage["content"];
  if (typeof content === "string") {
    return Buffer.byteLength(content, "utf8");
  }
  if (Array.isArray(content)) {
    const textParts: string[] = [];
    const allTextParts = content.every((part) => {
      if (
        isRecord(part) &&
        part["type"] === "text" &&
        typeof part["text"] === "string"
      ) {
        textParts.push(part["text"]);
        return true;
      }
      return false;
    });
    if (allTextParts) {
      return textParts.reduce((sum, text) => {
        return sum + Buffer.byteLength(text, "utf8");
      }, 0);
    }
  }
  return Buffer.byteLength(canonicalizeJson(content), "utf8");
}

/** Maps wire tool fingerprints and computes their combined byte length. */
function _extractToolFingerprints(
  tools: ReturnType<typeof extractWireFingerprint>["tools"],
): {
  toolFingerprints: InitialInput["toolFingerprints"];
  toolsTotalBytes: number;
} {
  const toolFingerprints = tools.map((tool) => {
    return {
      name: TOOL_NAME_SCHEMA.parse(tool.name),
      sha256: tool.sha256,
      bytes: tool.bytes,
    };
  });
  const toolsTotalBytes = toolFingerprints.reduce((sum, tool) => {
    return sum + tool.bytes;
  }, 0);
  return { toolFingerprints, toolsTotalBytes };
}

/** Assembles the content-free `InitialInput` summary from a fingerprint. */
function _assembleInitialInput(
  wire: ReturnType<typeof extractWireFingerprint>,
  parsed: unknown,
): InitialInput {
  if (!isRecord(parsed)) {
    throw new Error("Initial request must be a JSON object.");
  }
  const { toolFingerprints, toolsTotalBytes } = _extractToolFingerprints(
    wire.tools,
  );
  const addendumSection = wire.systemPrompt.sections.find((section) => {
    return section.name === "addendum";
  });
  const omittedRequestFields = OMITTED_REQUEST_FIELDS.filter((field) => {
    return !Object.prototype.hasOwnProperty.call(parsed, field);
  });
  const { requestFields, systemPrompt } = wire;
  return {
    systemPromptSha256: systemPrompt.sha256,
    systemPromptBytes: systemPrompt.bytes,
    toolsSha256: sha256Hex(canonicalizeJson(toolFingerprints)),
    toolsTotalBytes,
    sectionFingerprints: systemPrompt.sections,
    toolFingerprints,
    resourceByteCounts: {
      systemPromptBytes: systemPrompt.bytes,
      toolsTotalBytes,
      addendumBytes: addendumSection?.bytes ?? 0,
      totalBytes: systemPrompt.bytes + toolsTotalBytes,
    },
    effectiveRequestDefaults: {
      model: requestFields.model,
      stream: requestFields.stream,
      streamIncludeUsage: requestFields.stream_options.include_usage,
      store: requestFields.store,
      maxTokens: requestFields.max_tokens,
    },
    omittedRequestFields,
    taskBytes: _measureTaskBytes(parsed),
  };
}

/**
 * Extracts content-free initial-request measurements (hashes, byte counts,
 * defaults, omissions, and task bytes) without retaining any prompt text.
 *
 * @param body Raw UTF-8 JSON bytes of the first chat-completion request.
 * @param options Optional arm and declared path substitutions.
 * @returns Validated `InitialInput` summary.
 */
export function measureInitial(
  body: Uint8Array,
  options: Readonly<MeasureInitialOptions> = {},
): InitialInput {
  const parsed = parseStrictUniqueJson(body);
  const wire = extractWireFingerprint({
    arm: options.arm ?? "bare-pi",
    request: parsed,
    packageDir: options.packageDir,
    cwd: options.cwd,
  });
  return _assembleInitialInput(wire, parsed);
}
