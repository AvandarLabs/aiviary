import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { RECORD_SCHEMA } from "./cliFixture.constants.ts";
import type { CliFixture } from "./cliFixture.types.ts";

/** Encodes a working directory matching pi 1.8.0's session-dir naming. */
export function encodeSessionCwd(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]/, "");
  return `--${stripped.replace(/[/\\:]/g, "-")}--`;
}

/** Parses non-empty JSONL stdout lines into records. */
export function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split("\n")
    .filter((line) => {
      return line.trim() !== "";
    })
    .map((line) => {
      const parsed = RECORD_SCHEMA.parse(JSON.parse(line));
      return parsed;
    });
}

/** Returns the final assistant `message_end` payload from JSON/RPC events. */
export function findFinalAssistantMessage(
  events: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Record<string, unknown> | undefined {
  const assistantMessages = events.flatMap((event) => {
    if (event["type"] !== "message_end") {
      return [];
    }
    const parsed = RECORD_SCHEMA.safeParse(event["message"]);
    return parsed.success && parsed.data["role"] === "assistant"
      ? [parsed.data]
      : [];
  });
  return assistantMessages.at(-1);
}

/** Reads every persisted `.jsonl` session record for `fixture.project`. */
export async function readPersistedSessionRecords(
  fixture: Readonly<CliFixture>,
): Promise<Array<Record<string, unknown>>> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
  );
  const files = (await readdir(sessionDir)).filter((name) => {
    return name.endsWith(".jsonl");
  });
  const contents = await Promise.all(
    files.map((fileName) => {
      return readFile(join(sessionDir, fileName), "utf8");
    }),
  );
  return contents.flatMap((content) => {
    return parseJsonLines(content);
  });
}

/** Reads and parses every JSONL row from `runDirectory/ledger.jsonl`. */
export async function readLedgerRows(
  runDirectory: string,
): Promise<Array<Record<string, unknown>>> {
  const content = await readFile(join(runDirectory, "ledger.jsonl"), "utf8");
  return parseJsonLines(content);
}

/** Writes the `/probe-reload` extension into `root` and returns its path. */
export async function writeReloadProbeExtension(root: string): Promise<string> {
  const reloadExtPath = join(root, "reload-ext.mjs");
  await writeFile(
    reloadExtPath,
    `export default function (pi) {\n  pi.registerCommand("probe-reload", {\n    description: "trigger reload",\n    handler: async (_args, ctx) => { await ctx.reload(); },\n  });\n}\n`,
    "utf8",
  );
  return reloadExtPath;
}
