import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSchedule } from "../../schedule/schedule.ts";
import type { Slot } from "../../schedule/schedule.ts";
import { SUPERVISOR_UID_GID } from "../docker.ts";
import type { ContainerInspection, SupervisorDockerDriver } from "../docker.ts";
import type { MonotonicClock, OllamaResidencyClient } from "../supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute path to the repository root for schedule and compose fixtures. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Deterministic schedule seed shared across supervisor test suites. */
export const COMMON_ID =
  "e4e0b8d8105cfc3fdf25e75fab3056dd0fa7097ce3e36c9c428522f4e761abba";

/** Pinned Ollama model digest used by fake residency clients. */
export const PINNED_TEST_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

/** Returns deterministic evaluation slots from the repository schedule. */
export function getScheduleSlots(): Slot[] {
  return buildSchedule(COMMON_ID, { root: REPO_ROOT });
}

/** Deterministic fake monotonic clock with manually advanceable timers. */
export function createFakeClock(initialNs = 1_000_000_000n): {
  clock: MonotonicClock;
  advanceMs: (deltaMs: number) => void;
} {
  let now = initialNs;
  const timers = new Set<{ fireAt: bigint; callback: () => void }>();
  return {
    clock: {
      nowNs: () => {
        return now;
      },
      setTimer: (waitMs, callback) => {
        const entry = {
          fireAt: now + BigInt(Math.max(0, Math.trunc(waitMs))) * 1_000_000n,
          callback,
        };
        timers.add(entry);
        return {
          cancel: () => {
            timers.delete(entry);
          },
        };
      },
    },
    advanceMs: (deltaMs) => {
      now += BigInt(deltaMs) * 1_000_000n;
      const due = [...timers]
        .filter((entry) => {
          return entry.fireAt <= now;
        })
        .sort((left, right) => {
          return left.fireAt < right.fireAt ? -1 : 1;
        });
      due.forEach((entry) => {
        if (timers.has(entry)) {
          timers.delete(entry);
          entry.callback();
        }
      });
    },
  };
}

/** Builds a valid inspected container satisfying isolation rules. */
export function validContainerInspection(): ContainerInspection {
  return {
    id: "container-slot-1",
    imageDigest: `sha256:${"a".repeat(64)}`,
    networkMode: "none",
    user: SUPERVISOR_UID_GID,
    privileged: false,
    capDrop: ["ALL"],
    capAdd: [],
    securityOpt: ["no-new-privileges:true"],
    mounts: [
      {
        source: "/var/lib/m2/runtime",
        destination: "/opt/m2/workspace",
        readOnly: true,
      },
      {
        source: "/var/lib/m2/node",
        destination: "/opt/m2/bin",
        readOnly: true,
      },
      {
        source: "slot-1-relay",
        destination: "/run/m2/relay",
        readOnly: false,
      },
    ],
  };
}

/** Builds a minimal valid synthetic chat request body. */
export function syntheticChatBody(prompt = "Reply with OK."): Buffer {
  return Buffer.from(
    JSON.stringify({
      model: "inkling-2-mini-128k",
      stream: true,
      stream_options: { include_usage: true },
      store: false,
      max_tokens: 32768,
      messages: [
        {
          role: "system",
          content: [
            "You are a coding assistant.",
            "<tools>\nread, bash, edit, write\n</tools>",
            "<rules>\nStay focused.\n</rules>",
            "<docs>\n- Main documentation: /run/m2/home/launch/package/README.md\n</docs>",
            "<cwd>\n/app\n</cwd>",
          ].join("\n\n"),
        },
        { role: "user", content: prompt },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    }),
    "utf8",
  );
}

/** Builds a fake Ollama residency client with controllable loaded state. */
export function makeFakeResidencyClient(initiallyLoaded: boolean): {
  client: OllamaResidencyClient;
  warmCalls: () => number;
  setLoaded: (loaded: boolean) => void;
} {
  let loaded = initiallyLoaded;
  let warms = 0;
  return {
    client: {
      listTags: async () => {
        return [
          { name: "inkling-2-mini-128k:latest", digest: PINNED_TEST_DIGEST },
        ];
      },
      listRunning: async () => {
        return loaded
          ? [
              {
                name: "inkling-2-mini-128k:latest",
                digest: PINNED_TEST_DIGEST,
                contextLength: 131072,
              },
              { name: "other-model:latest" },
            ]
          : [{ name: "other-model:latest" }];
      },
      warmModel: async () => {
        warms += 1;
        loaded = true;
      },
    },
    warmCalls: () => {
      return warms;
    },
    setLoaded: (nextLoaded) => {
      loaded = nextLoaded;
    },
  };
}

/** Starts a local fake upstream HTTP server with controllable SSE responses. */
export async function startControllableUpstream(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ url: URL; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address.");
  }
  return {
    url: new URL(`http://127.0.0.1:${address.port}`),
    close: () => {
      return new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => {
          resolvePromise();
        });
      });
    },
  };
}

/** Sleeps briefly to let microtasks and local sockets settle in tests. */
export function delayMs(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

/** Builds a baseline no-op fake `SupervisorDockerDriver` for overrides. */
export function createBaseFakeDriver(
  overrides: Partial<SupervisorDockerDriver> = {},
): SupervisorDockerDriver {
  return {
    inspectContainer: async () => {
      return validContainerInspection();
    },
    verifyWorkerCgroup: async () => {},
    execInWorkerCgroup: () => {
      return {
        exitPromise: Promise.resolve({ exitCode: 0, signal: null }),
      };
    },
    freezeWorkerCgroup: async () => {},
    killWorkerCgroup: async () => {
      return { confirmed: true };
    },
    unfreezeWorkerCgroup: async () => {},
    ...overrides,
  };
}
