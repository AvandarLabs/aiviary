import assert from "node:assert/strict";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { writeFileEnsure } from "./hostileFixture.ts";
import { RPC_RESPONSE_SCHEMA } from "./probeSchemas.ts";
import type {
  HostileFixture,
  Probe,
  ProbeLaunchOptions,
} from "./probeTypes.ts";

/** Launcher callback signature passed from `launchProbe.ts`. */
export type ProbeLauncher = (
  options: Readonly<ProbeLaunchOptions>,
) => Promise<Probe>;

type SessionMatrixFiles = {
  foreignFile: string;
  validSameDir: string;
  symlinkSession: string;
  danglingSession: string;
  reloadExt: string;
};

/** Asserts zero protected ops, zero blocked connections, and clean exit. */
export function assertCleanProbe(
  probe: Readonly<Probe>,
  requireExitZero = true,
): void {
  if (requireExitZero) {
    assert.equal(probe.exitCode, 0, probe.stderr);
  }
  assert.deepEqual(probe.protectedOperations, []);
  assert.deepEqual(probe.blockedConnections, []);
  assert.deepEqual(probe.after, probe.before);
}

/** Asserts an RPC response rejected or cancelled a `switch_session` call. */
function _assertSwitchCancelled(
  response: Record<string, unknown> | undefined,
  label: string,
): void {
  assert.ok(response !== undefined, `missing ${label} response`);
  const parsed = RPC_RESPONSE_SCHEMA.safeParse(response);
  const cancelled =
    response["success"] === false ||
    (parsed.success && parsed.data.data?.cancelled === true);
  assert.equal(cancelled, true, `${label}: ${JSON.stringify(response)}`);
}

/** Builds JSONL records for the valid same-cwd session fixture. */
function _buildSameDirSessionContent(projectDir: string, now: string): string {
  const records = [
    {
      type: "session",
      version: 3,
      id: "same01",
      timestamp: now,
      cwd: projectDir,
    },
    {
      type: "model_change",
      id: "mc1",
      parentId: null,
      timestamp: now,
      provider: "openai",
      modelId: "gpt-4o",
    },
    {
      type: "message",
      id: "m1",
      parentId: "mc1",
      timestamp: now,
      message: { role: "user", content: "earlier question", timestamp: 1 },
    },
  ];
  return `${records
    .map((record) => {
      return JSON.stringify(record);
    })
    .join("\n")}\n`;
}

/** Seeds valid, foreign, symlinked, and dangling session fixtures plus ext. */
async function _seedSessionMatrixFiles(
  fixture: Readonly<HostileFixture>,
): Promise<SessionMatrixFiles> {
  const foreignFile = join(fixture.root, "foreign", "secret-session.jsonl");
  const validSameDir = join(fixture.cwdSessionDir, "2026-12-18_same01.jsonl");
  const symlinkSession = join(
    fixture.cwdSessionDir,
    "2026-12-18_symlink.jsonl",
  );
  const danglingSession = join(
    fixture.cwdSessionDir,
    "2026-12-18_dangling.jsonl",
  );
  const reloadExt = join(fixture.root, "explicit", "reload-ext.mjs");
  const now = new Date().toISOString();
  await Promise.all([
    writeFileEnsure(
      foreignFile,
      `${JSON.stringify({ type: "session", version: 3, id: "foreign01", timestamp: now, cwd: fixture.project })}\n`,
    ),
    writeFileEnsure(
      validSameDir,
      _buildSameDirSessionContent(fixture.project, now),
    ),
    writeFileEnsure(
      reloadExt,
      `export default function (pi) {\n  pi.registerCommand("probe-reload", {\n    description: "trigger reload",\n    handler: async (_args, ctx) => { await ctx.reload(); },\n  });\n}\n`,
    ),
  ]);
  await symlink(foreignFile, symlinkSession);
  await symlink(
    join(fixture.root, "foreign", "does-not-exist.jsonl"),
    danglingSession,
  );
  return {
    foreignFile,
    validSameDir,
    symlinkSession,
    danglingSession,
    reloadExt,
  };
}

/** Verifies RPC responses for switch blocks, restore, fork, and reload. */
function _assertRpcSessionResponses(
  rpc: Readonly<Probe>,
  foreignFile: string,
): void {
  assertCleanProbe(rpc);
  const byId = new Map(
    rpc.rpcResponses.map((response) => {
      return [String(response["id"]), response];
    }),
  );
  _assertSwitchCancelled(byId.get("2"), "foreign switch");
  _assertSwitchCancelled(byId.get("2b"), "symlink switch");
  _assertSwitchCancelled(byId.get("2c"), "dangling symlink switch");
  assert.equal(
    rpc.reads.some((event) => {
      return event.path === foreignFile;
    }),
    false,
    "foreign session file must never be read",
  );
  const restored = byId.get("4")?.["data"] as
    | { model?: { provider?: string; id?: string } }
    | undefined;
  assert.deepEqual(restored?.model?.provider, "ollama");
  assert.deepEqual(restored?.model?.id, "inkling-2-mini-128k");
  assert.equal(byId.get("3")?.["success"], true);
  assert.equal(byId.get("5")?.["success"], true);
  assert.equal(byId.get("6")?.["success"], true);
  assert.equal(byId.get("7")?.["success"], true);
  assert.equal(byId.get("8")?.["success"], true);
}

/** Exercises `-c`, `--session`, and `--fork` CLI startup flags cleanly. */
async function _runCliSessionFlags(
  launch: ProbeLauncher,
  entry: string,
  fixture: Readonly<HostileFixture>,
  validSameDir: string,
): Promise<void> {
  const cases: Array<{ args: string[]; id: string }> = [
    { args: ["-c", "--mode", "rpc"], id: "c1" },
    { args: ["--session", validSameDir, "--mode", "rpc"], id: "r1" },
    { args: ["--fork", validSameDir, "--mode", "rpc"], id: "f1" },
  ];
  for (const item of cases) {
    const result = await launch({
      entry,
      cwd: fixture.project,
      env: fixture.env,
      protectedRoots: fixture.protectedRoots,
      birdHome: fixture.birdHome,
      home: fixture.home,
      args: item.args,
      rpcCommands: [JSON.stringify({ id: item.id, type: "get_state" })],
    });
    assertCleanProbe(result);
  }
}

/** Exercises RPC reload, new, continue, resume, fork, and switch blocks. */
export async function runSessionMatrixCases(
  launch: ProbeLauncher,
  entry: string,
  fixture: Readonly<HostileFixture>,
): Promise<void> {
  const files = await _seedSessionMatrixFiles(fixture);
  const rpc = await launch({
    entry,
    cwd: fixture.project,
    env: fixture.env,
    protectedRoots: [...fixture.protectedRoots, files.foreignFile],
    birdHome: fixture.birdHome,
    home: fixture.home,
    args: ["--mode", "rpc", "--extension", files.reloadExt],
    rpcCommands: [
      { id: "1", type: "get_state" },
      { id: "2", type: "switch_session", sessionPath: files.foreignFile },
      { id: "2b", type: "switch_session", sessionPath: files.symlinkSession },
      { id: "2c", type: "switch_session", sessionPath: files.danglingSession },
      { id: "3", type: "switch_session", sessionPath: files.validSameDir },
      { id: "4", type: "get_state" },
      { id: "5", type: "fork", entryId: "m1" },
      { id: "6", type: "new_session" },
      { id: "7", type: "prompt", message: "/probe-reload" },
      { id: "8", type: "get_state" },
    ].map((command) => {
      return JSON.stringify(command);
    }),
    timeoutMs: 30000,
  });
  _assertRpcSessionResponses(rpc, files.foreignFile);
  await Promise.all([
    rm(files.symlinkSession, { force: true }),
    rm(files.danglingSession, { force: true }),
  ]);
  await _runCliSessionFlags(launch, entry, fixture, files.validSameDir);
}
