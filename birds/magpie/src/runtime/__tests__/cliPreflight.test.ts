import { afterEach, describe, expect, it } from "vitest";
import { createCliFixture } from "./cliFixture.ts";
import type { CliFixture, CliSpawnRecord } from "./cliFixture.ts";
import {
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createObservedShowPayload,
  createObservedTagRow,
  createObservedTagsPayload,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "./observations.ts";

const GIB = 2 ** 30;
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

describe("Magpie parent CLI preflight", () => {
  it("completes cold launch preflight through post-acquire proof before spawning pi", async () => {
    const fixture = await _buildFixture("cold");
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      availableMemoryBytes: 32 * GIB,
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.sinkHits).toBe(0);
    expect(result.unexpectedRequests).toEqual([]);
    const requestSequence = result.requests.map(({ method, path }) => {
      return `${method} ${path}`;
    });
    expect(requestSequence.slice(0, 6)).toEqual([
      "GET /api/tags",
      "POST /api/show",
      "GET /api/ps",
      "GET /api/ps",
      "POST /api/generate",
      "GET /api/ps",
    ]);
    expect(requestSequence.length).toBeGreaterThan(6);
    expect(
      requestSequence.slice(6).every((entry) => {
        return [
          "GET /api/tags",
          "POST /api/show",
          "GET /api/ps",
          "POST /api/generate",
        ].includes(entry);
      }),
    ).toBe(true);
    const generateRequest = result.requests.find(({ path }) => {
      return path === "/api/generate";
    });
    expect(generateRequest?.body).toEqual({
      model: OBSERVED_MODEL_ID,
      stream: false,
      keep_alive: "10m",
    });
    expect(result.stderr).toContain(`Loading ${OBSERVED_MODEL_ID} into Ollama`);
    expect(_findPiSpawns(result.spawns).length).toBeGreaterThanOrEqual(1);
    expect(result.chatRequests.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("skips preload on a healthy warm resident and verifies fresh PS proof", async () => {
    const fixture = await _buildFixture("warm");
    const result = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      availableMemoryBytes: "unavailable",
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.sinkHits).toBe(0);
    expect(result.unexpectedRequests).toEqual([]);
    const requestSequence = result.requests.map(({ method, path }) => {
      return `${method} ${path}`;
    });
    expect(requestSequence.slice(0, 4)).toEqual([
      "GET /api/tags",
      "POST /api/show",
      "GET /api/ps",
      "GET /api/ps",
    ]);
    expect(requestSequence.length).toBeGreaterThan(4);
    expect(
      requestSequence.slice(4).every((entry) => {
        return ["GET /api/tags", "POST /api/show", "GET /api/ps"].includes(
          entry,
        );
      }),
    ).toBe(true);
    expect(_findPiSpawns(result.spawns).length).toBeGreaterThanOrEqual(1);
    expect(result.chatRequests.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("blocks spawn on incompatible /api/show metadata without echoing raw server text", async () => {
    const fixture = await _buildFixture("warm");
    const rawSentinel = "SECRET_SERVER_DETAIL_9876";
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        show: () => {
          return {
            status: 200,
            body: createObservedShowPayload({
              parameters: `num_ctx 65536\n# ${rawSentinel}`,
            }),
          };
        },
      },
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.chatRequests).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(failed.stderr).toContain("http://127.0.0.1:11434");
    expect(failed.stderr).toContain("POST /api/show");
    expect(failed.stderr).toContain("ollama --version");
    expect(failed.stderr).toContain(`ollama show ${OBSERVED_MODEL_ID}`);
    expect(failed.stderr).not.toContain(rawSentinel);
  }, 20_000);

  it("blocks spawn and skips preload when cold-launch available memory is below threshold", async () => {
    const fixture = await _buildFixture("cold");
    const observedBytes = 32 * GIB - 1;
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      availableMemoryBytes: observedBytes,
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.chatRequests).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(
      failed.requests.some(({ path }) => {
        return path === "/api/generate";
      }),
    ).toBe(false);
    expect(failed.stderr).toContain("ollama ps");
    expect(failed.stderr).toContain(String(observedBytes));
    expect(failed.stderr).toContain(String(32 * GIB));
  }, 20_000);

  it("blocks spawn on a partially GPU-resident target without attempting reload", async () => {
    const fixture = await _buildFixture("warm");
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        ps: () => {
          return {
            status: 200,
            body: createSyntheticPsPayload([
              createSyntheticResidentRow({
                size: SYNTHETIC_LOADED_SIZE,
                size_vram: SYNTHETIC_LOADED_SIZE - 1,
                expires_at: new Date(Date.now() + 20 * 60_000).toISOString(),
              }),
            ]),
          };
        },
      },
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.chatRequests).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(
      failed.requests.some(({ path }) => {
        return path === "/api/generate";
      }),
    ).toBe(false);
    expect(failed.stderr).toContain("ollama ps");
  }, 20_000);

  it("blocks cold load alongside foreign residents without mutating Ollama", async () => {
    const fixture = await _buildFixture("cold");
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      handlers: {
        ps: () => {
          return {
            status: 200,
            body: createSyntheticPsPayload([
              createSyntheticForeignResidentRow({
                expiresAtMs: Date.now() + 10 * 60_000,
              }),
            ]),
          };
        },
      },
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.chatRequests).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(
      failed.requests.some(({ path }) => {
        return path === "/api/generate";
      }),
    ).toBe(false);
    expect(failed.stderr).toContain("ollama ps");
  }, 20_000);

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

  it("blocks cold load when available memory cannot be read", async () => {
    const fixture = await _buildFixture("cold");
    const failed = await fixture.runCli({
      args: ["--mode", "json", "--print", "--no-session"],
      input: "Reply with OK.\n",
      availableMemoryBytes: "unavailable",
    });

    expect(failed.code).toBe(1);
    expect(_findPiSpawns(failed.spawns)).toEqual([]);
    expect(failed.stdout).toBe("");
    expect(failed.sinkHits).toBe(0);
    expect(
      failed.requests.some(({ path }) => {
        return path === "/api/generate";
      }),
    ).toBe(false);
    expect(failed.stderr).toContain("ollama ps");
    expect(failed.stderr).toContain(String(32 * GIB));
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
