import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CliFixture,
  CliServerHandlers,
} from "./cliFixture/cliFixture.types.ts";
import {
  findFinalAssistantMessage,
  parseJsonLines,
} from "./cliFixture/cliFixtureSessionHelpers.ts";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import { createReadToolSseResponse } from "./cliLockHelpers.ts";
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
            return createReadToolSseResponse({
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
          return createReadToolSseResponse({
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
});
