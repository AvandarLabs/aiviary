import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createObservations } from "./createObservations.ts";

type TempFixture = {
  root: string;
  cwd: string;
  birdHome: string;
  packageDir: string;
  childHome: string;
  cleanup: () => Promise<void>;
};

const _fixtures: TempFixture[] = [];

async function _createTempFixture(): Promise<TempFixture> {
  const rawRoot = await mkdtemp(join(tmpdir(), "magpie-observations-"));
  const root = await realpath(rawRoot);
  const cwd = join(root, "workspace");
  const birdHome = join(root, "bird-home");
  const launchDirectory = join(birdHome, "launch-0123456789abcdef");
  const packageDir = join(launchDirectory, "package");
  const childHome = join(launchDirectory, "home");
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(packageDir, { recursive: true }),
    mkdir(childHome, { recursive: true }),
  ]);
  const fixture: TempFixture = {
    root,
    cwd,
    birdHome,
    packageDir,
    childHome,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
  _fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  await Promise.all(
    _fixtures.splice(0).map((fixture) => {
      return fixture.cleanup();
    }),
  );
});

function _createWriteCall(filePath: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-write",
    toolName: "write",
    input: { path: filePath, content: "updated\n" },
  };
}

function _createEditCall(filePath: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "tc-edit",
    toolName: "edit",
    input: {
      path: filePath,
      edits: [{ oldText: "before", newText: "after" }],
    },
  };
}

type GenericToolResultEvent = Exclude<
  ToolResultEvent,
  { toolName: "bash" | "edit" | "write" | "read" | "grep" | "find" | "ls" }
>;

function _createReadResult(
  options: Readonly<{
    path: string;
    isError?: boolean;
    details?: unknown;
  }>,
): ToolResultEvent {
  const event: GenericToolResultEvent = {
    type: "tool_result",
    toolCallId: "tc-read-result",
    toolName: "read",
    input: { path: options.path },
    content: [{ type: "text", text: "file contents" }],
    isError: options.isError ?? false,
    details: options.details,
  };
  return event;
}

function _createFakePi(): {
  pi: Pick<ExtensionAPI, "appendEntry">;
  entries: Array<{ customType: string; data: unknown }>;
  appendEntry: ReturnType<typeof vi.fn>;
} {
  const entries: Array<{ customType: string; data: unknown }> = [];
  const appendEntry = vi.fn((customType: string, data?: unknown) => {
    entries.push({ customType, data });
  });
  return { pi: { appendEntry }, entries, appendEntry };
}

describe("createObservations read credit and shadow logging", () => {
  it("logs rewrite for existing-target writes and unread-edit for unread edits with counters only", async () => {
    const fixture = await _createTempFixture();
    const existingPath = join(fixture.cwd, "existing.ts");
    const newPath = join(fixture.cwd, "created.ts");
    await writeFile(existingPath, "before\n", "utf8");

    const { pi, entries } = _createFakePi();
    const observations = createObservations({ pi, cwd: fixture.cwd });

    observations.admit({
      event: _createWriteCall("created.ts"),
      target: { path: newPath, exists: false },
    });
    expect(entries).toEqual([]);

    observations.admit({
      event: _createWriteCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });
    observations.admit({
      event: _createEditCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });
    observations.admit({
      event: _createWriteCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });
    observations.admit({
      event: _createEditCall("existing.ts"),
      target: { path: existingPath, exists: true },
    });

    expect(entries).toEqual([
      { customType: "magpie-guards", data: { kind: "rewrite", count: 1 } },
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 1 } },
      { customType: "magpie-guards", data: { kind: "rewrite", count: 2 } },
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 2 } },
    ]);
  });

  it("suppresses unread-edit after a successful stock file read across path aliases with workspace and cwd modes", async () => {
    const fixture = await _createTempFixture();
    const spaceDirectory = join(fixture.cwd, "dir name");
    const realFile = join(spaceDirectory, "sample.ts");
    const symlinkAlias = join(fixture.cwd, "alias.ts");
    const urlFile = join(fixture.cwd, "via-url.ts");
    const homeFile = join(fixture.childHome, "from-home.ts");
    const cwdOnlyFile = join(fixture.cwd, "cwd-only.ts");
    const cwdOnlyLink = join(fixture.cwd, "cwd-link.ts");
    await mkdir(spaceDirectory, { recursive: true });
    await Promise.all([
      writeFile(realFile, "before\n", "utf8"),
      writeFile(urlFile, "before\n", "utf8"),
      writeFile(homeFile, "before\n", "utf8"),
      writeFile(cwdOnlyFile, "before\n", "utf8"),
    ]);
    await Promise.all([
      symlink(realFile, symlinkAlias),
      symlink(cwdOnlyFile, cwdOnlyLink),
    ]);

    const workspace = await createWorkspace({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
    });
    const workspaceFakePi = _createFakePi();
    const workspaceObservations = createObservations({
      pi: workspaceFakePi.pi,
      cwd: fixture.cwd,
      workspace: { ...workspace, isCaseInsensitive: true },
    });

    await workspaceObservations.read(_createReadResult({ path: "@alias.ts" }));
    await workspaceObservations.read(
      _createReadResult({ path: pathToFileURL(urlFile).href }),
    );
    await workspaceObservations.read(
      _createReadResult({ path: "~/from-home.ts" }),
    );

    workspaceObservations.admit({
      event: _createEditCall("dir\u00A0name/sample.ts"),
      target: { path: realFile, exists: true },
    });
    workspaceObservations.admit({
      event: _createEditCall("via-url.ts"),
      target: { path: urlFile, exists: true },
    });
    workspaceObservations.admit({
      event: _createEditCall("~/from-home.ts"),
      target: { path: homeFile, exists: true },
    });
    workspaceObservations.admit({
      event: _createEditCall("DIR NAME/SAMPLE.TS"),
      target: { path: join(spaceDirectory, "SAMPLE.TS"), exists: true },
    });
    expect(workspaceFakePi.entries).toEqual([]);

    // Prior read does not suppress shadow rewrite logging for write calls.
    workspaceObservations.admit({
      event: _createWriteCall("dir name/sample.ts"),
      target: { path: realFile, exists: true },
    });
    expect(workspaceFakePi.entries).toEqual([
      { customType: "magpie-guards", data: { kind: "rewrite", count: 1 } },
    ]);

    // Default `{ pi, cwd }` mode maps aliases and isolates per-run state.
    const cwdFakePi = _createFakePi();
    const cwdObservations = createObservations({
      pi: cwdFakePi.pi,
      cwd: fixture.cwd,
      homeDir: fixture.childHome,
    });
    await cwdObservations.read(_createReadResult({ path: "@cwd-link.ts" }));
    await cwdObservations.read(_createReadResult({ path: "~/from-home.ts" }));
    await cwdObservations.read(
      _createReadResult({ path: "dir\u00A0name/sample.ts" }),
    );
    cwdObservations.admit({
      event: _createEditCall("cwd-only.ts"),
      target: { path: cwdOnlyFile, exists: true },
    });
    cwdObservations.admit({
      event: _createEditCall("~/from-home.ts"),
      target: { path: homeFile, exists: true },
    });
    cwdObservations.admit({
      event: _createEditCall("dir name/sample.ts"),
      target: { path: realFile, exists: true },
    });
    expect(cwdFakePi.entries).toEqual([]);

    // Fresh per-run observer starts without prior run read credit.
    const nextRunFakePi = _createFakePi();
    const nextRunObservations = createObservations({
      pi: nextRunFakePi.pi,
      cwd: fixture.cwd,
    });
    nextRunObservations.admit({
      event: _createEditCall("cwd-only.ts"),
      target: { path: cwdOnlyFile, exists: true },
    });
    expect(nextRunFakePi.entries).toEqual([
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 1 } },
    ]);
  });

  it("gives no read credit for failed reads, directories, read-dir-redirect, bash, or prior writes", async () => {
    const fixture = await _createTempFixture();
    const targetFile = join(fixture.cwd, "app.ts");
    const subdirectory = join(fixture.cwd, "folder");
    const directoryLink = join(fixture.cwd, "folder-link");
    await writeFile(targetFile, "before\n", "utf8");
    await mkdir(subdirectory, { recursive: true });
    await symlink(subdirectory, directoryLink);

    const { pi, entries } = _createFakePi();
    const observations = createObservations({ pi, cwd: fixture.cwd });

    await observations.read(
      _createReadResult({ path: "app.ts", isError: true }),
    );
    await observations.read(_createReadResult({ path: "folder" }));
    await observations.read(_createReadResult({ path: "folder-link" }));
    await observations.read(
      _createReadResult({
        path: "app.ts",
        details: {
          readDirRedirect: { path: subdirectory, entries: 1, total: 1 },
        },
      }),
    );
    await observations.read({
      type: "tool_result",
      toolCallId: "tc-bash",
      toolName: "bash",
      input: { command: "cat app.ts" },
      content: [{ type: "text", text: "before\n" }],
      isError: false,
      details: undefined,
    });

    observations.admit({
      event: _createWriteCall("app.ts"),
      target: { path: targetFile, exists: true },
    });
    observations.admit({
      event: _createEditCall("app.ts"),
      target: { path: targetFile, exists: true },
    });
    expect(entries).toEqual([
      { customType: "magpie-guards", data: { kind: "rewrite", count: 1 } },
      { customType: "magpie-guards", data: { kind: "unread-edit", count: 1 } },
    ]);
  });

  it("swallows logger throws and read lookup failures without disrupting calls", async () => {
    const fixture = await _createTempFixture();
    const targetFile = join(fixture.cwd, "safe.ts");
    const danglingLink = join(fixture.cwd, "dangling.ts");
    await writeFile(targetFile, "before\n", "utf8");
    await symlink(join(fixture.cwd, "missing-target.ts"), danglingLink);

    const throwingAppendEntry = vi.fn(() => {
      throw new Error("appendEntry failed");
    });
    const observations = createObservations({
      pi: { appendEntry: throwingAppendEntry },
      cwd: fixture.cwd,
    });

    await expect(
      observations.read(_createReadResult({ path: "missing.ts" })),
    ).resolves.toBeUndefined();
    await expect(
      observations.read(_createReadResult({ path: "dangling.ts" })),
    ).resolves.toBeUndefined();
    await expect(
      observations.read(_createReadResult({ path: "file://invalid.host/x" })),
    ).resolves.toBeUndefined();
    await expect(
      observations.read(_createReadResult({ path: "bad\0path.ts" })),
    ).resolves.toBeUndefined();

    expect(() => {
      observations.admit({
        event: _createEditCall("safe.ts"),
        target: { path: targetFile, exists: true },
      });
    }).not.toThrow();
    expect(() => {
      observations.admit({
        event: _createWriteCall("safe.ts"),
        target: { path: targetFile, exists: true },
      });
    }).not.toThrow();
    expect(() => {
      observations.admit({
        event: _createEditCall("safe.ts"),
        target: undefined,
      });
    }).not.toThrow();

    expect(throwingAppendEntry).toHaveBeenCalledTimes(2);
    expect(throwingAppendEntry).toHaveBeenNthCalledWith(1, "magpie-guards", {
      kind: "unread-edit",
      count: 1,
    });
    expect(throwingAppendEntry).toHaveBeenNthCalledWith(2, "magpie-guards", {
      kind: "rewrite",
      count: 1,
    });
  });
});
