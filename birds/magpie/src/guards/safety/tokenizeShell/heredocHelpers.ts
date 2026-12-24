import {
  scanBacktickSubstitution,
  type NestedScanStep,
  type PendingHeredoc,
  type ScanNestedDollarFunction,
} from "./tokenizeShell.types.ts";

/** Scans embedded `$(...)` and backtick commands inside an unquoted heredoc. */
function _extractHeredocEmbedded(
  options: Readonly<{
    body: string;
    scanNestedDollar: ScanNestedDollarFunction;
  }>,
): { ok: boolean; commands: string[] } {
  const { body, scanNestedDollar } = options;
  const commands: string[] = [];
  let index = 0;
  while (index < body.length) {
    const character = body[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "$") {
      const scanned = scanNestedDollar({
        input: body,
        index,
        embeddedOut: commands,
        inDoubleQuotes: true,
        depth: 0,
      });
      if (!scanned.ok) {
        return { ok: false, commands };
      }
      index = scanned.nextIndex;
      continue;
    }
    if (character === "`") {
      const backtick = scanBacktickSubstitution({
        input: body,
        startIndex: index,
      });
      if (!backtick.ok) {
        return { ok: false, commands };
      }
      commands.push(backtick.inner);
      index = backtick.nextIndex;
      continue;
    }
    index += 1;
  }
  return { ok: true, commands };
}

/** Consumes one heredoc body up to its matching delimiter line. */
function _consumeSingleHeredoc(
  options: Readonly<{
    input: string;
    startIndex: number;
    spec: PendingHeredoc;
    embeddedOut: string[];
    scanNestedDollar: ScanNestedDollarFunction;
  }>,
): NestedScanStep {
  const { input, startIndex, spec, embeddedOut, scanNestedDollar } = options;
  let index = startIndex;
  const bodyLines: string[] = [];
  let closed = false;
  while (index <= input.length) {
    const newlineIndex = input.indexOf("\n", index);
    const lineEnd = newlineIndex === -1 ? input.length : newlineIndex;
    const rawLine = input.slice(index, lineEnd).replace(/\r$/, "");
    const candidate = spec.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
    index = newlineIndex === -1 ? input.length + 1 : newlineIndex + 1;
    if (candidate === spec.delimiter) {
      closed = true;
      break;
    }
    bodyLines.push(rawLine);
  }
  if (!closed) {
    return { ok: false, reason: "Unterminated heredoc in shell command." };
  }
  const body = bodyLines.join("\n");
  if (spec.delimiterWord !== undefined) {
    spec.delimiterWord.heredocBody = body;
  }
  if (!spec.isQuoted) {
    const extracted = _extractHeredocEmbedded({
      body,
      scanNestedDollar,
    });
    if (!extracted.ok) {
      return { ok: false, reason: "Unclosed substitution in heredoc body." };
    }
    extracted.commands.forEach((nestedCommand) => {
      embeddedOut.push(nestedCommand);
    });
  }
  return { ok: true, nextIndex: Math.min(index, input.length) };
}

/**
 * Consumes all queued heredoc bodies starting immediately after `\n`.
 *
 * Called by `tokenizeShell` and `parenSubstitutionHelpers`.
 */
export function consumeHeredocs(
  options: Readonly<{
    input: string;
    startIndex: number;
    heredocs: readonly PendingHeredoc[];
    embeddedOut: string[];
    scanNestedDollar: ScanNestedDollarFunction;
  }>,
): NestedScanStep {
  return options.heredocs.reduce<NestedScanStep>(
    (previous, spec) => {
      if (!previous.ok) {
        return previous;
      }
      return _consumeSingleHeredoc({
        input: options.input,
        startIndex: previous.nextIndex,
        spec,
        embeddedOut: options.embeddedOut,
        scanNestedDollar: options.scanNestedDollar,
      });
    },
    { ok: true, nextIndex: options.startIndex },
  );
}
