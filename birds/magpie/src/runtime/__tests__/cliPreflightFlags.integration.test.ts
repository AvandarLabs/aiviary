import { afterEach, describe, expect, it } from "vitest";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import type {
  CliFixture,
  CliSpawnRecord,
} from "./cliFixture/cliFixture.types.ts";
import {
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  WRONG_BUILD_DIGEST,
  createObservedTagRow,
  createObservedTagsPayload,
} from "./observations.ts";

const fixtures: CliFixture[] = [];

async function _buildFixture(
  initialResident: "warm" | "cold" = "warm",
): Promise<CliFixture> {
  const fixture = await createCliFixture({ initialResident });
  fixtures.push(fixture);
  return fixture;
}

function _findPiSpawns(spawns: readonly CliSpawnRecord[]): CliSpawnRecord[] {
  return spawns.filter(({ args }) => {
    return args.some((arg) => {
      return arg.endsWith("dist/bundle/cli.js");
    });
  });
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => {
      return fixture.close();
    }),
  );
});

describe("Magpie parent CLI preflight blocking and flag precedence", () => {
  it("blocks spawn on HTTP 500 without echoing arbitrary server bodies", async () => {
    const fixture = await _buildFixture("warm");
    const rawBodySecret = "RAW_SERVER_STACK_TRACE_4242";
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        tags: () => {
          return {
            status: 500,
            body: rawBodySecret,
          };
        },
      },
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(failed.stderr).toContain("HTTP 500");
    expect(failed.stderr).toContain("http://127.0.0.1:11434");
    expect(failed.stderr).toContain("ollama --version");
    expect(failed.stderr).toContain(`ollama show ${OBSERVED_MODEL_ID}`);
    expect(failed.stderr).not.toContain(rawBodySecret);
  }, 20_000);

  it("tears down timed-out runs cleanly without leaking delayed handlers", async () => {
    const fixture = await _buildFixture("warm");
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      timeoutMs: 300,
      handlers: {
        tags: () => {
          return {
            status: 200,
            delayMs: 10_000,
            body: createObservedTagsPayload(),
          };
        },
      },
    });

    expect(result.timedOut).toBe(true);
    expect(_findPiSpawns(result.spawns)).toEqual([]);
    expect(result.sinkHits).toBe(0);
  }, 10_000);

  it("blocks spawn with server recovery copy when local Ollama is unavailable", async () => {
    const fixture = await _buildFixture("warm");
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      ollamaUnavailable: true,
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.requests).toEqual([]);
    expect(failed.chatRequests).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(failed.stderr).toContain("http://127.0.0.1:11434");
    expect(failed.stderr).toContain("GET /api/tags");
    expect(failed.stderr).toContain("ollama serve");
  }, 20_000);

  it("proves the redirect sink reachable, then denies preflight redirects with zero sink hits", async () => {
    const fixture = await _buildFixture("warm");
    const controlHits = await fixture.verifySinkReachable();
    expect(controlHits).toBe(1);

    const tagsRedirect = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        tags: (_request, context) => {
          return {
            status: 302,
            headers: { location: `${context.sinkUrl}/tags-redirect-trap` },
          };
        },
      },
    });

    expect(tagsRedirect.code).toBe(1);
    expect(_findPiSpawns(tagsRedirect.spawns)).toEqual([]);
    expect(tagsRedirect.stdout).toBe("");
    expect(tagsRedirect.sinkHits).toBe(0);
    expect(tagsRedirect.stderr).toContain("redirect");
    expect(tagsRedirect.stderr).toContain("ollama --version");
    expect(tagsRedirect.stderr).toContain(`ollama show ${OBSERVED_MODEL_ID}`);
    expect(tagsRedirect.stderr).not.toContain("tags-redirect-trap");

    const showRedirect = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        show: (_request, context) => {
          return {
            status: 307,
            headers: { location: `${context.sinkUrl}/show-redirect-trap` },
          };
        },
      },
    });

    expect(showRedirect.code).toBe(1);
    expect(_findPiSpawns(showRedirect.spawns)).toEqual([]);
    expect(showRedirect.stdout).toBe("");
    expect(showRedirect.sinkHits).toBe(0);
    expect(showRedirect.stderr).toContain("redirect");
    expect(showRedirect.stderr).not.toContain("show-redirect-trap");
  }, 30_000);

  it("blocks spawn on wrong model digest and reports observed vs expected digests", async () => {
    const fixture = await _buildFixture("warm");
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        tags: () => {
          return {
            status: 200,
            body: createObservedTagsPayload([
              createObservedTagRow({ digest: WRONG_BUILD_DIGEST }),
            ]),
          };
        },
      },
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(failed.stderr).toContain(WRONG_BUILD_DIGEST);
    expect(failed.stderr).toContain(OBSERVED_PINNED_DIGEST);
    expect(failed.stderr).toContain("ollama --version");
    expect(failed.stderr).toContain(`ollama show ${OBSERVED_MODEL_ID}`);
  }, 20_000);

  it("blocks spawn on missing tag with Modelfile and digest verification instructions", async () => {
    const fixture = await _buildFixture("warm");
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        tags: () => {
          return {
            status: 200,
            body: createObservedTagsPayload([]),
          };
        },
      },
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(failed.stderr).toContain("FROM inkling-2-mini");
    expect(failed.stderr).toContain("PARAMETER num_ctx 131072");
    expect(failed.stderr).toContain(
      `ollama create ${OBSERVED_MODEL_ID} -f Modelfile`,
    );
    expect(failed.stderr).toContain(OBSERVED_PINNED_DIGEST);
  }, 20_000);

  it("keeps help, version, and engine help completely network-free", async () => {
    const fixture = await _buildFixture("warm");

    const help = await fixture.runCli({ args: ["--help"] });
    expect(help.code, help.stderr).toBe(0);
    expect(help.requests).toEqual([]);
    expect(help.chatRequests).toEqual([]);
    expect(help.sinkHits).toBe(0);
    expect(_findPiSpawns(help.spawns)).toEqual([]);

    const version = await fixture.runCli({ args: ["--version"] });
    expect(version.code, version.stderr).toBe(0);
    expect(version.requests).toEqual([]);
    expect(version.chatRequests).toEqual([]);
    expect(version.sinkHits).toBe(0);
    expect(_findPiSpawns(version.spawns)).toEqual([]);

    const piHelp = await fixture.runCli({ args: ["--pi-help"] });
    expect(piHelp.code, piHelp.stderr).toBe(0);
    expect(piHelp.requests).toEqual([]);
    expect(piHelp.chatRequests).toEqual([]);
    expect(piHelp.sinkHits).toBe(0);
    expect(_findPiSpawns(piHelp.spawns).length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it.each([
    ["--agent-dir", "/tmp/forbidden-agent"],
    ["--session-dir", "/tmp/forbidden-session"],
    ["--api-key", "forbidden-key"],
    ["--model", "openai/gpt-4o"],
    ["--model=openai/gpt-4o"],
    ["--model"],
    ["--models", "openai/gpt-4o"],
    ["--models=openai/gpt-4o"],
    ["--models"],
    ["--provider", "openai"],
    ["--provider=openai"],
    ["--provider"],
  ])(
    "rejects denied flag %j before any HTTP request or engine spawn",
    async (...args) => {
      const fixture = await _buildFixture("warm");
      const failed = await fixture.runCli({ args });

      expect(failed.code).toBe(1);
      expect(_findPiSpawns(failed.spawns)).toEqual([]);
      expect(failed.requests).toEqual([]);
      expect(failed.chatRequests).toEqual([]);
      expect(failed.stdout).toBe("");
      expect(failed.sinkHits).toBe(0);
    },
    20_000,
  );
});
