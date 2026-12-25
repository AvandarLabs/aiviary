import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import {
  buildPlanningChildArgvSuffixFromIdentity,
  buildPlanningRpcFlagFromIdentity,
} from "../planning/readPolicy/readPolicyArgvHelpers.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  parsePlanningStatusText,
} from "../planning/readPolicy/readPolicyStatusHelpers.ts";
import {
  createObservedShowPayload,
  createObservedTagsPayload,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../runtime/__tests__/observations.ts";
import {
  createMockEventRegistry,
  createPrescribedModel,
  installWireRequestRecorder,
  resetGlobalOwner,
  type MockHandler,
} from "./mainLockCoreTestHelpers.ts";

/** Run ID used in planning model-lock fixtures. */
export const PLAN_LOCK_RUN_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
/** Correlation token paired with the fixture run ID. */
export const PLAN_LOCK_NONCE = "fedcba9876543210fedcba9876543210";
/** Planning launch flag value for model-lock fixtures. */
export const PLAN_LOCK_TOKEN = buildPlanningRpcFlagFromIdentity({
  runId: PLAN_LOCK_RUN_ID,
  correlation: PLAN_LOCK_NONCE,
});
/** Fixed RPC argument suffix for a valid fixture launch. */
export const PLAN_LOCK_SUFFIX = buildPlanningChildArgvSuffixFromIdentity({
  runId: PLAN_LOCK_RUN_ID,
  correlation: PLAN_LOCK_NONCE,
});

/** Directories and cleanup for a planning model-lock launch. */
export type PlanningLockFixture = {
  root: string;
  cwd: string;
  otherCwd: string;
  packageDir: string;
  sessionDir: string;
  cleanup: () => void;
};

/** Creates a workspace and isolated launch layout for lock tests. */
export function seedPlanningLockFixture(): PlanningLockFixture {
  const rawRoot = mkdtempSync(join(tmpdir(), "magpie-plan-lock-"));
  const root = realpathSync(rawRoot);
  const cwd = join(root, "workspace");
  const otherCwd = join(root, "other-workspace");
  const birdHome = join(root, "bird-home");
  const launchRoot = join(birdHome, "launch");
  const packageDir = join(launchRoot, "package");
  const sessionDir = join(birdHome, "sessions");
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(otherCwd, { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(join(launchRoot, "home"), { recursive: true });
  mkdirSync(join(launchRoot, "tmp"), { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(cwd, "src", "date.ts"),
    "export function parseDate() { return null; }\n",
  );
  return {
    root,
    cwd,
    otherCwd,
    packageDir,
    sessionDir,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Serves healthy model probes and records the requested paths. */
export function installHealthyOllamaFetch(): Array<{ url: string }> {
  const wireRequests: Array<{ url: string }> = [];
  globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
    const pathname = new URL(String(input)).pathname;
    wireRequests.push({ url: pathname });
    if (pathname === "/api/tags") {
      return new Response(JSON.stringify(createObservedTagsPayload()), {
        status: 200,
      });
    }
    if (pathname === "/api/show") {
      return new Response(JSON.stringify(createObservedShowPayload()), {
        status: 200,
      });
    }
    if (pathname === "/api/ps") {
      return new Response(
        JSON.stringify(
          createSyntheticPsPayload([
            createSyntheticResidentRow({
              expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
            }),
          ]),
        ),
        {
          status: 200,
        },
      );
    }
    return new Response("{}", { status: 200 });
  };
  return wireRequests;
}

/** Creates the fake extension API used to assert planning hook registration. */
export function createPlanningLockMockPi(
  flags: Readonly<Record<string, unknown>> = {},
): {
  pi: ExtensionAPI;
  handlers: Map<string, MockHandler>;
  getHandlerCount: (event: string) => number;
  registeredTools: Map<string, ToolDefinition>;
  registerFlag: ReturnType<typeof vi.fn>;
  registerTool: ReturnType<typeof vi.fn>;
  getFlag: ReturnType<typeof vi.fn>;
} {
  const { handlers, getHandlerCount, on } = createMockEventRegistry();
  const registerFlag = vi.fn();
  const registeredTools = new Map<string, ToolDefinition>();
  const registerTool = vi.fn((tool: ToolDefinition) => {
    registeredTools.set(tool.name, tool);
  });
  const getFlag = vi.fn((name: string) => {
    return flags[name];
  });
  const setModel = vi.fn(async () => {
    return true;
  });
  // Third-party ExtensionAPI has dozens of methods unused by these hooks.
  const pi = {
    on,
    setModel,
    registerFlag,
    registerTool,
    registerCommand: vi.fn(),
    getFlag,
  } as unknown as ExtensionAPI;
  return {
    pi,
    handlers,
    getHandlerCount,
    registeredTools,
    registerFlag,
    registerTool,
    getFlag,
  };
}

type PlanningLockContextFixture = {
  setStatus: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  ctx: {
    mode: "rpc" | "tui" | "print" | "json";
    cwd: string;
    hasUI: boolean;
    model: Record<string, unknown>;
    scopedModels: Array<{ model: Record<string, unknown> }>;
    sessionManager: { getSessionDir: () => string };
    ui: {
      notify: ReturnType<typeof vi.fn>;
      setStatus: ReturnType<typeof vi.fn>;
      confirm: ReturnType<typeof vi.fn>;
    };
    abort: ReturnType<typeof vi.fn>;
    hasPendingMessages: () => boolean;
  };
};

/** Creates an extension context that records planning status and UI calls. */
export function createPlanningLockContext(
  options: Readonly<{
    cwd: string;
    sessionDir: string;
    mode?: "rpc" | "tui" | "print" | "json";
  }>,
): PlanningLockContextFixture {
  const activeModel = createPrescribedModel();
  const setStatus = vi.fn();
  const notify = vi.fn();
  const abort = vi.fn();
  return {
    setStatus,
    notify,
    abort,
    ctx: {
      mode: options.mode ?? "rpc",
      cwd: options.cwd,
      hasUI: true,
      model: activeModel,
      scopedModels: [{ model: activeModel }],
      sessionManager: {
        getSessionDir: (): string => {
          return options.sessionDir;
        },
      },
      ui: {
        notify,
        setStatus,
        confirm: vi.fn(async () => {
          return false;
        }),
      },
      abort,
      hasPendingMessages: (): boolean => {
        return false;
      },
    },
  };
}

/** Returns parsed planning status updates recorded by the fake UI. */
export function extractPlanStatusPayloads(
  setStatus: ReturnType<typeof vi.fn>,
): Array<Record<string, unknown>> {
  return setStatus.mock.calls
    .filter((call) => {
      return call[0] === MAGPIE_PLAN_STATUS_KEY && typeof call[1] === "string";
    })
    .map((call) => {
      const parsed = parsePlanningStatusText(call[1]);
      expect(parsed).toBeDefined();
      return parsed!;
    });
}

/** Runs a lock test with fixture argv and restores the process environment. */
export async function withLockEnvironment(
  options: Readonly<{
    argv: readonly string[];
    cwd: string;
    packageDir: string;
    healthyOllama?: boolean;
    runTest: (wireRequests: Array<{ url: string }>) => Promise<void>;
  }>,
): Promise<void> {
  const prevArgv = process.argv;
  const prevPackageDir = process.env["PI_PACKAGE_DIR"];
  const prevExitCode = process.exitCode;
  const prevFetch = globalThis.fetch;
  const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(options.cwd);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => {
    return true;
  });
  process.argv = [...options.argv];
  process.env["PI_PACKAGE_DIR"] = options.packageDir;
  resetGlobalOwner();
  const wireRequests =
    options.healthyOllama === false
      ? installWireRequestRecorder()
      : installHealthyOllamaFetch();
  try {
    await options.runTest(wireRequests);
  } finally {
    process.argv = prevArgv;
    globalThis.fetch = prevFetch;
    cwdSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = prevExitCode;
    resetGlobalOwner();
    if (prevPackageDir === undefined) {
      delete process.env["PI_PACKAGE_DIR"];
    } else {
      process.env["PI_PACKAGE_DIR"] = prevPackageDir;
    }
  }
}
