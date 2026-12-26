/** Hides private folders and IDs in one text. */
export type TextRedactor = (text: string) => string;

type RedactorOptions = {
  workspace: string;
  /** Root of the repository, if there is one. */
  topLevel?: string;
  birdHome: string;
  home?: string;
  /** IDs of builds, plans, and guard runs. */
  recordIds: readonly string[];
};

type Replacement = { pattern: RegExp; text: string };

/** Characters that end a path in running text. */
const _PATH_END = "\\s\"'`)\\]}>,;";

/** Characters that do not show, or that change how others are shown. */
const _INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Keeps a folder from matching inside a longer name. */
const _NAME_END = String.raw`(?![\w-]|\.\w)`;

/** Escapes a text for use in a regular expression. */
function _escapeForPattern(text: string): string {
  return text.replaceAll(/[\\^$.*+?()[\]{}|/-]/g, String.raw`\$&`);
}

/**
 * Builds the pattern of a folder, or nothing if there is none to hide.
 *
 * macOS shows `/tmp` and `/var` with and without `/private`.
 */
function _buildFolderPattern(folder: string | undefined): string | undefined {
  const name = folder?.replace(/^\/private(?=\/)/, "").replace(/\/+$/, "");
  return name === undefined || name === ""
    ? undefined
    : String.raw`(?<![\w.-])(?:\/private)?${_escapeForPattern(name)}`;
}

/** Creates the replacements for one folder, from the longest match down. */
function _createFolderReplacements(
  options: Readonly<{
    folder: string | undefined;
    prefix: string;
    self: string;
  }>,
): Replacement[] {
  const pattern = _buildFolderPattern(options.folder);
  return pattern === undefined
    ? []
    : [
        {
          pattern: new RegExp(`${pattern}/(?=[^${_PATH_END}])`, "gi"),
          text: options.prefix,
        },
        {
          pattern: new RegExp(`${pattern}/?${_NAME_END}`, "gi"),
          text: options.self,
        },
      ];
}

/**
 * Creates a function that hides private folders and IDs.
 *
 * Files in the workspace become relative paths. Everything in Magpie's own home
 * disappears, because those paths hold the IDs of guard runs.
 */
export function createTextRedactor(
  options: Readonly<RedactorOptions>,
): TextRedactor {
  const { workspace, topLevel, birdHome, home, recordIds } = options;
  const birdHomePattern = _buildFolderPattern(birdHome);
  const replacements: Replacement[] = [
    ...(birdHomePattern === undefined
      ? []
      : [
          {
            pattern: new RegExp(
              `${birdHomePattern}${_NAME_END}[^${_PATH_END}]*`,
              "gi",
            ),
            text: "<private record>",
          },
        ]),
    ..._createFolderReplacements({ folder: workspace, prefix: "", self: "." }),
    ..._createFolderReplacements({
      folder: topLevel,
      prefix: "<repository>/",
      self: "<repository>",
    }),
    ..._createFolderReplacements({ folder: home, prefix: "~/", self: "~" }),
    ...recordIds.map((recordId) => {
      return {
        pattern: new RegExp(_escapeForPattern(recordId), "gi"),
        text: "<ID>",
      };
    }),
  ];
  return (text) => {
    return replacements.reduce((redactedText, replacement) => {
      return redactedText.replaceAll(replacement.pattern, replacement.text);
    }, text);
  };
}

/** Puts a text on one line and spells out its invisible characters. */
export function textToVisibleLine(text: string): string {
  return text
    .replaceAll(/\r\n?|[\n\t]/g, " ")
    .replaceAll(_INVISIBLE_CHARACTERS, (character) => {
      return `\\u{${character.codePointAt(0)?.toString(16) ?? ""}}`;
    });
}

/**
 * Quotes untrusted text as inline code in GitHub's Markdown.
 *
 * GitHub reads no mention, link, HTML, or closing keyword inside code. The fence
 * is longer than any run of backticks in the text, so nothing can end it early.
 * A pipe would still end a table cell, so it is escaped there.
 */
export function quoteAsCode(
  options: Readonly<{ text: string; isInTable?: boolean }>,
): string {
  const line = textToVisibleLine(options.text);
  if (line.trim() === "") {
    return "(blank)";
  }
  // A backslash before the pipe would escape the escape, so a space parts them.
  const content = options.isInTable
    ? line.replaceAll(/\\(?=\|)/g, "\\ ").replaceAll("|", "\\|")
    : line;
  const longestRun = Math.max(
    0,
    ...Array.from(content.matchAll(/`+/g), ([run]) => {
      return run.length;
    }),
  );
  const fence = "`".repeat(longestRun + 1);
  const padding = /^`|`$/.test(content) ? " " : "";
  return `${fence}${padding}${content}${padding}${fence}`;
}
