import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Output } from "@avandar/aiviary-core";
import {
  AgentSessionRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import magpieModelLock from "../../../extensions/magpieModelLock.ts";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import {
  MAGPIE_RUNTIME_OWNER_SYMBOL,
  bindSession,
} from "../bindSession/bindSession.ts";
import { createSessionOwner } from "../session/session.ts";
import {
  createCliFixture,
  createSseChatResponse,
  encodeSessionCwd,
  estimateChatPayloadTokens,
  findFinalAssistantMessage,
  parseJsonLines,
  startRpcDriver,
  writeReloadProbeExtension,
} from "./cliFixture.ts";
import type {
  CliEndpointResponse,
  CliFixture,
  CliServerHandlers,
  RpcSessionDriver,
} from "./cliFixture.ts";
import {
  WRONG_BUILD_DIGEST,
  createObservedTagRow,
  createObservedTagsPayload,
  createSyntheticPsPayload,
} from "./observations.ts";

const fixtures: CliFixture[] = [];

async function _buildFixture(
  options: Readonly<{
    initialResident?: "warm" | "cold";
    handlers?: Readonly<CliServerHandlers>;
  }> = {},
): Promise<CliFixture> {
  const fixture = await createCliFixture({
    initialResident: options.initialResident ?? "warm",
    handlers: options.handlers,
  });
  fixtures.push(fixture);
  return fixture;
}

function _createReadToolSseResponse(
  options: Readonly<{ toolCallId: string; path: string; body: unknown }>,
): CliEndpointResponse {
  const tokens = estimateChatPayloadTokens(options.body);
  return createSseChatResponse({
    toolCall: {
      id: options.toolCallId,
      name: "read",
      argumentsJson: JSON.stringify({ path: options.path }),
    },
    finishReason: "tool_calls",
    usagePlacement: "inline",
    usage: {
      prompt_tokens: tokens,
      completion_tokens: 12,
      total_tokens: tokens + 12,
    },
  });
}

function _buildSameDirSeedLines(
  options: Readonly<{ nowIso: string; realProject: string }>,
): string {
  const entries = [
    {
      type: "session",
      version: 3,
      id: "same01",
      timestamp: options.nowIso,
      cwd: options.realProject,
    },
    {
      type: "model_change",
      id: "mc1",
      parentId: null,
      timestamp: options.nowIso,
      provider: "openai",
      modelId: "gpt-4o",
    },
    {
      type: "message",
      id: "m1",
      parentId: "mc1",
      timestamp: options.nowIso,
      message: { role: "user", content: "earlier turn", timestamp: 1 },
    },
  ];
  return `${entries
    .map((entry) => {
      return JSON.stringify(entry);
    })
    .join("\n")}\n`;
}

async function _seedSessionSwitchFiles(fixture: Readonly<CliFixture>): Promise<{
  sessionDir: string;
  foreignFile: string;
  sameDirFile: string;
  reloadExt: string;
}> {
  const realProject = await realpath(fixture.project).catch(() => {
    return resolve(fixture.project);
  });
  const sessionDir = join(
    fixture.birdHome,
    "agent",
    "sessions",
    encodeSessionCwd(realProject),
  );
  const foreignDir = join(fixture.root, "foreign");
  const reloadExt = await writeReloadProbeExtension(fixture.root);
  await Promise.all([
    mkdir(sessionDir, { recursive: true }),
    mkdir(foreignDir, { recursive: true }),
  ]);
  const nowIso = new Date().toISOString();
  const foreignFile = join(foreignDir, "foreign.jsonl");
  const sameDirFile = join(sessionDir, "2026-12-20_same01.jsonl");
  await Promise.all([
    writeFile(
      foreignFile,
      `${JSON.stringify({ type: "session", version: 3, id: "foreign01", timestamp: nowIso, cwd: realProject })}\n`,
      "utf8",
    ),
    writeFile(
      sameDirFile,
      _buildSameDirSeedLines({ nowIso, realProject }),
      "utf8",
    ),
  ]);
  return { sessionDir, foreignFile, sameDirFile, reloadExt };
}

function _isReadyStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("ready ·");
}

function _isBlockedStatus(text: string | undefined): boolean {
  return text !== undefined && text.startsWith("blocked ·");
}

function _assertValidJsonlOutput(rpc: Readonly<RpcSessionDriver>): void {
  expect(() => {
    rpc.getAllStdoutLines().forEach((line) => {
      JSON.parse(line);
    });
  }).not.toThrow();
}

async function _withRpcSession(
  options: Readonly<{
    fixture: Readonly<CliFixture>;
    extraArgs?: readonly string[];
    failMagpieReloadMarkerPath?: string;
    run: (rpc: RpcSessionDriver) => Promise<void>;
  }>,
): Promise<void> {
  const rpc = await startRpcDriver({
    fixture: options.fixture,
    extraArgs: options.extraArgs,
    failMagpieReloadMarkerPath: options.failMagpieReloadMarkerPath,
  });
  let closed = false;
  try {
    await options.run(rpc);
    await rpc.close();
    closed = true;
  } finally {
    if (!closed) {
      await rpc.close();
    }
  }
}

async function _triggerReloadLatch(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; onDrop: () => void }>,
): Promise<void> {
  const { rpc, onDrop } = options;
  const failCursor = rpc.getStatusHistory().length;
  onDrop();
  const reloadFail = await rpc.sendCommand({
    id: "reload-fail",
    type: "prompt",
    message: "/probe-reload",
  });
  expect(reloadFail).toMatchObject({
    success: true,
    data: { disposition: "handled" },
  });
  await rpc.waitForStatus({
    predicate: _isBlockedStatus,
    fromIndex: failCursor,
  });
  const failTransitions = rpc.getStatusHistory().slice(failCursor);
  expect(failTransitions).toContain(undefined);
  expect(
    failTransitions.some((text) => {
      return text !== undefined && text.startsWith("waiting ·");
    }),
  ).toBe(true);
  expect(failTransitions.at(-1)).toMatch(/^blocked ·/);
}

async function _assertFailedReloadBlocksPrompt(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    markerPath: string;
    expectedStderrFragment: string;
  }>,
): Promise<void> {
  const { rpc, markerPath, expectedStderrFragment } = options;
  await writeFile(markerPath, "1", "utf8");
  const statusCursor = rpc.getStatusHistory().length;
  await rpc.sendCommand({
    id: "reload-broken",
    type: "prompt",
    message: "/probe-reload",
  });
  await rpc.waitForStatus({
    predicate: (text) => {
      return text === undefined;
    },
    fromIndex: statusCursor,
  });

  const eventCursor = rpc.getEvents().length;
  await rpc.sendCommand({
    id: "prompt-after-broken-reload",
    type: "prompt",
    message: "Should never reach provider.",
  });
  await rpc.waitForEvent({
    predicate: (event) => {
      return event["type"] === "agent_settled";
    },
    fromIndex: eventCursor,
  });

  const postEvents = rpc.getEvents().slice(eventCursor);
  expect(findFinalAssistantMessage(postEvents)).toMatchObject({
    role: "assistant",
    stopReason: "error",
  });
  expect(rpc.getStderr()).toContain(expectedStderrFragment);
  expect(rpc.isAlive()).toBe(true);
  _assertValidJsonlOutput(rpc);
}

async function _triggerBrokenReload(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; markerPath: string }>,
): Promise<void> {
  await writeFile(options.markerPath, "1", "utf8");
  const statusCursor = options.rpc.getStatusHistory().length;
  await options.rpc.sendCommand({
    id: "reload-broken",
    type: "prompt",
    message: "/probe-reload",
  });
  await options.rpc.waitForStatus({
    predicate: (text) => {
      return text === undefined;
    },
    fromIndex: statusCursor,
  });
}

async function _readRpcSessionFile(
  options: Readonly<{ rpc: Readonly<RpcSessionDriver>; id: string }>,
): Promise<string | undefined> {
  const state = await options.rpc.sendCommand({
    id: options.id,
    type: "get_state",
  });
  return (state["data"] as { sessionFile?: string } | undefined)?.sessionFile;
}

async function _assertFailedReloadBlocksForeignSwitch(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    markerPath: string;
    sessionDir: string;
    foreignFile: string;
    expectedStderrFragment: string;
  }>,
): Promise<void> {
  const { rpc, markerPath, sessionDir, foreignFile, expectedStderrFragment } =
    options;
  const originalSession = await _readRpcSessionFile({
    rpc,
    id: "state-before",
  });
  const beforeInventory = (await readdir(sessionDir)).sort();
  await _triggerBrokenReload({ rpc, markerPath });

  const foreignSwitch = await rpc.sendCommand({
    id: "foreign-after-broken-reload",
    type: "switch_session",
    sessionPath: foreignFile,
  });
  const foreignData = foreignSwitch["data"] as
    | { cancelled?: boolean }
    | undefined;
  expect(
    foreignSwitch["success"] === false || foreignData?.cancelled === true,
  ).toBe(true);
  const currentSession = await _readRpcSessionFile({ rpc, id: "state-after" });
  expect(currentSession).not.toBe(foreignFile);
  expect(currentSession).toBe(originalSession);
  expect((await readdir(sessionDir)).sort()).toEqual(beforeInventory);
  expect(rpc.getStderr()).toContain(expectedStderrFragment);
  expect(rpc.isAlive()).toBe(true);
  _assertValidJsonlOutput(rpc);
}

async function _assertSwitchAndModelRestore(
  options: Readonly<{
    rpc: Readonly<RpcSessionDriver>;
    foreignFile: string;
    sameDirFile: string;
  }>,
): Promise<void> {
  const { rpc, foreignFile, sameDirFile } = options;
  const foreignSwitch = await rpc.sendCommand({
    id: "foreign",
    type: "switch_session",
    sessionPath: foreignFile,
  });
  const foreignData = foreignSwitch["data"] as
    | { cancelled?: boolean }
    | undefined;
  expect(
    foreignSwitch["success"] === false || foreignData?.cancelled === true,
  ).toBe(true);
  expect(
    (
      await rpc.sendCommand({
        id: "same",
        type: "switch_session",
        sessionPath: sameDirFile,
      })
    )["success"],
  ).toBe(true);
  const restored = await rpc.sendCommand({ id: "state1", type: "get_state" });
  expect(restored["data"]).toMatchObject({
    model: { provider: MAGPIE_MODEL.provider, id: MAGPIE_MODEL.id },
  });
}

async function _assertForkNewAndHealthyReload(
  rpc: Readonly<RpcSessionDriver>,
): Promise<void> {
  expect(
    (await rpc.sendCommand({ id: "fork1", type: "fork", entryId: "m1" }))[
      "success"
    ],
  ).toBe(true);
  expect(
    (await rpc.sendCommand({ id: "new1", type: "new_session" }))["success"],
  ).toBe(true);
  const reloadCursor = rpc.getStatusHistory().length;
  expect(
    (
      await rpc.sendCommand({
        id: "reload1",
        type: "prompt",
        message: "/probe-reload",
      })
    )["success"],
  ).toBe(true);
  const reloadReady = await rpc.waitForStatus({
    predicate: _isReadyStatus,
    fromIndex: reloadCursor,
  });
  expect(reloadReady).toMatch(/^ready ·/);
  expect(rpc.getStatusHistory().slice(reloadCursor)).toContain(undefined);
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie real-CLI child lock, transport, and lease lifecycle", () => {
  it.each([
    {
      label: "json print",
      args: ["--mode", "json", "--print", "--no-session"],
    },
    { label: "text print", args: ["--print", "--no-session"] },
  ])(
    "fails nonzero in $label mode with zero chat requests when child startup detects drift",
    async ({ args }) => {
      const fixture = await _buildFixture();
      const secretSentinel = "SECRET_PROMPT_DO_NOT_LEAK_7171";
      const result = await fixture.runCli({
        args,
        input: `${secretSentinel}\n`,
        handlers: {
          tags: (_request, context) => {
            if (context.callIndex === 0) {
              return undefined;
            }
            return {
              status: 200,
              body: createObservedTagsPayload([
                createObservedTagRow({ digest: WRONG_BUILD_DIGEST }),
              ]),
            };
          },
        },
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.chatRequests).toEqual([]);
      expect(result.sinkHits).toBe(0);
      expect(result.stderr).toContain(WRONG_BUILD_DIGEST);
      expect(result.stderr).not.toContain(secretSentinel);
      if (args.includes("json")) {
        expect(() => {
          return parseJsonLines(result.stdout);
        }).not.toThrow();
      }
    },
    30_000,
  );

  it("stops before the second chat request when residency is lost between tool turns", async () => {
    const fixture = await _buildFixture();
    await writeFile(join(fixture.project, "note.txt"), "hello\n", "utf8");
    let dropResident = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read note.txt and summarize it.\n",
      handlers: {
        ps: (_request, context) => {
          return dropResident && context.callIndex >= 8
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request, context) => {
          if (context.callIndex === 0) {
            dropResident = true;
            return _createReadToolSseResponse({
              toolCallId: "call_read_1",
              path: "note.txt",
              body: request.body,
            });
          }
          return undefined;
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(
      result.requests.some(({ path }) => {
        return path === "/api/generate";
      }),
    ).toBe(false);
    expect(result.sinkHits).toBe(0);
    expect(result.stderr).toContain("ollama ps");
    expect(
      parseJsonLines(result.stdout).some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(true);
  }, 30_000);

  it("replaces a tool-calling assistant turn with empty error content when post-chat verification fails", async () => {
    const fixture = await _buildFixture();
    await writeFile(
      join(fixture.project, "post-check-note.txt"),
      "should not be read\n",
      "utf8",
    );
    let dropResident = false;

    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Read post-check-note.txt.\n",
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request) => {
          dropResident = true;
          return _createReadToolSseResponse({
            toolCallId: "call_read_blocked",
            path: "post-check-note.txt",
            body: request.body,
          });
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(result.sinkHits).toBe(0);
    expect(result.stderr).toContain("ollama ps");
    const events = parseJsonLines(result.stdout);
    expect(
      events.some((event) => {
        return event["type"] === "tool_execution_start";
      }),
    ).toBe(false);
    expect(findFinalAssistantMessage(events)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      content: [],
    });
  }, 30_000);

  it.each([307, 308] as const)(
    "denies HTTP %d chat redirect with zero sink hits after positive sink control",
    async (redirectStatus) => {
      const fixture = await _buildFixture();
      expect(await fixture.verifySinkReachable()).toBe(1);
      const trapPath = `/chat-${redirectStatus}-trap-secret`;
      const result = await fixture.runCli({
        args: ["--mode", "json", "--print", "--no-session"],
        input: "Reply with OK.\n",
        handlers: {
          chat: (_request, context) => {
            return {
              status: redirectStatus,
              headers: { location: `${context.sinkUrl}${trapPath}` },
            };
          },
        },
      });

      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(result.sinkHits).toBe(0);
      expect(result.chatRequests).toHaveLength(1);
      expect(result.stderr).toContain("redirect");
      expect(result.stderr).not.toContain(trapPath);
      expect(() => {
        return parseJsonLines(result.stdout);
      }).not.toThrow();
    },
    30_000,
  );

  it("blocks a transient-error retry when the retry pre-send check fails, sending zero additional chat requests", async () => {
    const fixture = await _buildFixture();
    let sawFirstChat = false;
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        ps: () => {
          return sawFirstChat
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: () => {
          sawFirstChat = true;
          return {
            status: 503,
            headers: { "retry-after": "0" },
            body: { error: { message: "temporarily unavailable" } },
          };
        },
      },
    });

    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.chatRequests).toHaveLength(1);
    expect(result.sinkHits).toBe(0);
    expect(result.stderr).toContain("ollama ps");
    expect(() => {
      return parseJsonLines(result.stdout);
    }).not.toThrow();
  }, 30_000);

  it("verifies RPC status events, foreign switch denial, same-dir restore, fork, new, and healthy reload", async () => {
    const fixture = await _buildFixture();
    const { foreignFile, sameDirFile, reloadExt } =
      await _seedSessionSwitchFiles(fixture);

    await _withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      run: async (rpc) => {
        const readyStatus = await rpc.waitForStatus({
          predicate: _isReadyStatus,
        });
        expect(readyStatus).toContain(
          `${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}`,
        );
        expect(readyStatus).toContain("?/131072");
        await _assertSwitchAndModelRestore({ rpc, foreignFile, sameDirFile });
        await _assertForkNewAndHealthyReload(rpc);
      },
    });
  }, 45_000);

  it("keeps RPC reload failure latched across reloads without shutting down, while fresh processes succeed", async () => {
    let dropResident = false;
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });
    const reloadExt = await writeReloadProbeExtension(fixture.root);

    await _withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: _isReadyStatus });
        await _triggerReloadLatch({
          rpc,
          onDrop: () => {
            dropResident = true;
          },
        });
        expect(rpc.isAlive()).toBe(true);
        expect(rpc.getStderr()).toContain("ollama ps");

        const postLatchCursor = rpc.getStatusHistory().length;
        dropResident = false;
        await rpc.sendCommand({
          id: "reload-after-latch",
          type: "prompt",
          message: "/probe-reload",
        });
        await rpc.waitForStatus({
          predicate: _isBlockedStatus,
          fromIndex: postLatchCursor,
        });
        const transitions = rpc.getStatusHistory().slice(postLatchCursor);
        expect(transitions).toContain(undefined);
        expect(
          transitions.some((text) => {
            return (
              text !== undefined &&
              (text.startsWith("ready ·") || text.startsWith("waiting ·"))
            );
          }),
        ).toBe(false);

        const blocked = await rpc.sendCommand({
          id: "blocked-prompt",
          type: "prompt",
          message: "should not reach provider",
        });
        expect(blocked).toMatchObject({
          success: true,
          data: { disposition: "handled" },
        });
        expect(rpc.isAlive()).toBe(true);
        _assertValidJsonlOutput(rpc);
      },
    });

    expect(chatPaths).toHaveLength(0);
    const healthy = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
    });
    expect(healthy.timedOut).toBe(false);
    expect(healthy.code, healthy.stderr).toBe(0);
    expect(healthy.chatRequests).toHaveLength(1);
    expect(healthy.sinkHits).toBe(0);
  }, 45_000);

  it("blocks provider chat with diagnostic when magpieModelLock fails to reload after a healthy session", async () => {
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });
    const reloadExt = await writeReloadProbeExtension(fixture.root);
    const markerPath = join(fixture.root, "fail-magpie-reload");

    await _withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: _isReadyStatus });
        await _assertFailedReloadBlocksPrompt({
          rpc,
          markerPath,
          expectedStderrFragment: "session replacement",
        });
      },
    });
    expect(chatPaths).toHaveLength(0);
  }, 45_000);

  it("blocks provider chat with diagnostic when magpieModelLock fails to reload after a latched failure", async () => {
    let dropResident = false;
    const chatPaths: string[] = [];
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
        chat: (request) => {
          chatPaths.push(request.path);
          return undefined;
        },
      },
    });
    const reloadExt = await writeReloadProbeExtension(fixture.root);
    const markerPath = join(fixture.root, "fail-magpie-reload-latched");

    await _withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: _isReadyStatus });
        await _triggerReloadLatch({
          rpc,
          onDrop: () => {
            dropResident = true;
          },
        });
        dropResident = false;
        await _assertFailedReloadBlocksPrompt({
          rpc,
          markerPath,
          expectedStderrFragment: "ollama ps",
        });
      },
    });
    expect(chatPaths).toHaveLength(0);
  }, 45_000);

  it("blocks opening a foreign bird session after magpieModelLock fails to reload from a healthy session", async () => {
    const fixture = await _buildFixture();
    const { sessionDir, foreignFile, reloadExt } =
      await _seedSessionSwitchFiles(fixture);
    const markerPath = join(fixture.root, "fail-magpie-reload-confinement");

    await _withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: _isReadyStatus });
        await _assertFailedReloadBlocksForeignSwitch({
          rpc,
          markerPath,
          sessionDir,
          foreignFile,
          expectedStderrFragment: "session replacement",
        });
      },
    });
  }, 45_000);

  it("blocks opening a foreign bird session after magpieModelLock fails to reload from a latched session", async () => {
    let dropResident = false;
    const fixture = await _buildFixture({
      handlers: {
        ps: () => {
          return dropResident
            ? { status: 200, body: createSyntheticPsPayload([]) }
            : undefined;
        },
      },
    });
    const { sessionDir, foreignFile, reloadExt } =
      await _seedSessionSwitchFiles(fixture);
    const markerPath = join(fixture.root, "fail-magpie-reload-latched-switch");

    await _withRpcSession({
      fixture,
      extraArgs: ["--extension", reloadExt],
      failMagpieReloadMarkerPath: markerPath,
      run: async (rpc) => {
        await rpc.waitForStatus({ predicate: _isReadyStatus });
        await _triggerReloadLatch({
          rpc,
          onDrop: () => {
            dropResident = true;
          },
        });
        dropResident = false;
        await _assertFailedReloadBlocksForeignSwitch({
          rpc,
          markerPath,
          sessionDir,
          foreignFile,
          expectedStderrFragment: "ollama ps",
        });
      },
    });
  }, 45_000);

  function _createFakePiForImport(): {
    pi: ExtensionAPI;
    handlers: Map<string, (ev: unknown, ctx: unknown) => unknown>;
  } {
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
    const pi = {
      on: (event: string, fn: (ev: unknown, ctx: unknown) => unknown) => {
        handlers.set(event, fn);
        return () => {
          handlers.delete(event);
        };
      },
      setModel: vi.fn(async () => {
        return true;
      }),
    } as unknown as ExtensionAPI;
    return { pi, handlers };
  }

  function _createImportContext(
    manager: SessionManager,
  ): Record<string, unknown> {
    return {
      mode: "tui",
      model: {
        provider: MAGPIE_MODEL.provider,
        id: MAGPIE_MODEL.id,
        api: MAGPIE_MODEL.api,
        baseUrl: MAGPIE_MODEL.baseUrl,
        contextWindow: MAGPIE_MODEL.contextWindow,
        maxTokens: MAGPIE_MODEL.maxTokens,
        input: [MAGPIE_MODEL.input],
        compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
      },
      scopedModels: [],
      sessionManager: manager,
      ui: { notify: vi.fn(), setStatus: vi.fn() },
      abort: vi.fn(),
      shutdown: vi.fn(),
    };
  }

  async function _restoreDetachedImportGlobals(
    options: Readonly<{
      ctx: Record<string, unknown>;
      originalFetch: typeof fetch;
      savedOwner: unknown;
    }>,
  ): Promise<void> {
    const { pi, handlers } = _createFakePiForImport();
    const quitHandle = bindSession({
      pi,
      owner: createSessionOwner(),
      check: vi.fn(async () => {
        return {
          ok: false as const,
          code: "absent-during-session" as const,
          failure: { available: false as const, message: "x", fix: "y" },
        };
      }),
      reportError: vi.fn(),
    });
    await handlers.get("session_before_switch")?.(
      { type: "session_before_switch", reason: "new" },
      options.ctx,
    );
    await quitHandle.dispose();
    globalThis.fetch = options.originalFetch;
    const store = globalThis as Record<PropertyKey, unknown>;
    if (options.savedOwner === undefined) {
      Reflect.deleteProperty(store, MAGPIE_RUNTIME_OWNER_SYMBOL);
    } else {
      store[MAGPIE_RUNTIME_OWNER_SYMBOL] = options.savedOwner;
    }
  }

  function _createImportRuntime(
    options: Readonly<{
      manager: SessionManager;
      sessionFile: string | undefined;
      project: string;
    }>,
  ): AgentSessionRuntime {
    return new AgentSessionRuntime(
      {
        sessionManager: options.manager,
        sessionFile: options.sessionFile,
        extensionRunner: {
          hasHandlers: () => {
            return false;
          },
        },
      } as never,
      { cwd: options.project, agentDir: options.project } as never,
      async () => {
        throw new Error("createRuntime should not run");
      },
    );
  }

  async function _runDetachedImportCheck(
    options: Readonly<{
      sessionDir: string;
      project: string;
      foreignFile: string;
    }>,
  ): Promise<void> {
    const store = globalThis as Record<PropertyKey, unknown>;
    const savedOwner = store[MAGPIE_RUNTIME_OWNER_SYMBOL];
    const originalFetch = globalThis.fetch;
    const errorSpy = vi.spyOn(Output, "error").mockImplementation(() => {});
    const { pi, handlers } = _createFakePiForImport();
    const manager = SessionManager.create(options.project, options.sessionDir);
    const ctx = _createImportContext(manager);
    store[MAGPIE_RUNTIME_OWNER_SYMBOL] = createSessionOwner();
    try {
      magpieModelLock(pi);
      const beforeFiles = (await readdir(options.sessionDir)).sort();
      const originalFile = manager.getSessionFile();
      await handlers.get("session_before_switch")?.(
        { type: "session_before_switch", reason: "new" },
        ctx,
      );
      await handlers.get("session_shutdown")?.(
        { type: "session_shutdown", reason: "reload" },
        ctx,
      );
      const runtime = _createImportRuntime({
        manager,
        sessionFile: originalFile,
        project: options.project,
      });
      await expect(
        runtime.importFromJsonl(options.foreignFile),
      ).rejects.toThrow(/replacement|relaunch Magpie/i);
      expect((await readdir(options.sessionDir)).sort()).toEqual(beforeFiles);
      expect(runtime.session.sessionFile).toBe(originalFile);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      await _restoreDetachedImportGlobals({ ctx, originalFetch, savedOwner });
    }
  }

  it("prevents pinned AgentSessionRuntime.importFromJsonl from copying a foreign file into Magpie history after detached reload", async () => {
    const fixture = await _buildFixture();
    const { sessionDir, foreignFile } = await _seedSessionSwitchFiles(fixture);
    await _runDetachedImportCheck({
      sessionDir,
      project: fixture.project,
      foreignFile,
    });
  }, 30_000);
});
