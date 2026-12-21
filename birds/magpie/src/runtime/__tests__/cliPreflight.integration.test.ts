import { afterEach, describe, expect, it } from "vitest";
import { createCliFixture } from "./cliFixture/createCliFixture.ts";
import type {
  CliFixture,
  CliSpawnRecord,
} from "./cliFixture/cliFixture.types.ts";
import {
  OBSERVED_MODEL_ID,
  SYNTHETIC_LOADED_SIZE,
  createObservedShowPayload,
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

describe("Magpie parent CLI preflight admission", () => {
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
});
