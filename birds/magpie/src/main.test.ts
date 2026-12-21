import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import magpieModelLock from "../extensions/magpieModelLock.ts";
import { MAGPIE_MODEL } from "./model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { createCliFixture } from "./runtime/__tests__/cliFixture.ts";
import { MAGPIE_RUNTIME_OWNER_SYMBOL } from "./runtime/bindSession/bindSession.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "./runtime/session/buildStatus.ts";

function _writeFixture(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function _writeSkill(directory: string, name: string): string {
  const path = join(directory, name, "SKILL.md");
  _writeFixture(
    path,
    `---\nname: ${name}\ndescription: Test skill ${name}.\n---\nTest skill.`,
  );
  return path;
}

function _createPrescribedModel(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    provider: MAGPIE_MODEL.provider,
    id: MAGPIE_MODEL.id,
    api: MAGPIE_MODEL.api,
    baseUrl: MAGPIE_MODEL.baseUrl,
    contextWindow: MAGPIE_MODEL.contextWindow,
    maxTokens: MAGPIE_MODEL.maxTokens,
    input: [MAGPIE_MODEL.input],
    compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
    ...overrides,
  };
}

function _createMockPi(setModel: (model: unknown) => Promise<boolean>): {
  pi: ExtensionAPI;
  handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
} {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  // Third-party ExtensionAPI has dozens of methods unused by these hooks.
  const pi = {
    on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
      handlers.set(event, handler);
      return () => {
        if (handlers.get(event) === handler) {
          handlers.delete(event);
        }
      };
    },
    setModel,
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

function _resetGlobalOwner(): void {
  Reflect.deleteProperty(globalThis, MAGPIE_RUNTIME_OWNER_SYMBOL);
}

describe("Magpie's skill discovery", () => {
  it("loads explicitly selected skills without discovering machine, home or project skills", async () => {
    const fixture = await createCliFixture({ initialResident: "warm" });
    try {
      const { root: directory, home, birdHome: magpieHome, project } = fixture;
      _writeSkill(join(home, ".agents", "skills"), "global-probe");
      _writeSkill(join(magpieHome, "agent", "skills"), "home-probe");
      _writeSkill(join(project, ".agents", "skills"), "project-probe");
      _writeSkill(join(project, ".pi", "skills"), "pi-project-probe");
      const selectedSkill = _writeSkill(directory, "explicit-probe");
      const promptPath = join(directory, "system-prompt.txt");
      const extensionPath = join(directory, "probe.mjs");
      _writeFixture(
        extensionPath,
        `
        import { writeFileSync } from "node:fs";
        export default function (pi) {
          pi.on("session_start", (_event, ctx) => {
            writeFileSync(${JSON.stringify(promptPath)}, ctx.getSystemPrompt());
            ctx.shutdown();
          });
        }
      `,
      );
      const args = [
        "--mode",
        "rpc",
        "--no-session",
        "--approve",
        "--skill",
        selectedSkill,
        "--extension",
        extensionPath,
      ];
      const result = await fixture.runCli({
        args,
        env: { MAGPIE_OFFLINE: "1" },
        input: "",
        timeoutMs: 15_000,
      });
      expect(result.timedOut).toBe(false);
      expect(result.code, result.stderr).toBe(0);
      expect(result.unexpectedRequests).toEqual([]);
      expect(
        result.requests.map(({ method, path }) => {
          return `${method} ${path}`;
        }),
      ).toEqual([
        "GET /api/tags",
        "POST /api/show",
        "GET /api/ps",
        "GET /api/ps",
        "GET /api/tags",
        "POST /api/show",
        "GET /api/ps",
        "GET /api/ps",
      ]);
      const prompt = readFileSync(promptPath, "utf8");
      expect(prompt).toContain("explicit-probe");
      expect(prompt).not.toContain("global-probe");
      expect(prompt).not.toContain("home-probe");
      expect(prompt).not.toContain("project-probe");
    } finally {
      await fixture.close();
    }
  }, 20000);

  it("starts without reading or modifying persistent models.json and skips tags on help", () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-iso-main-"));
    try {
      const home = join(directory, "home");
      const magpieHome = join(home, ".magpie");
      const project = join(directory, "project");
      mkdirSync(project, { recursive: true });
      const originalModels = Buffer.from("{broken persistent models");
      const originalSettings = Buffer.from("{broken persistent settings");
      _writeFixture(join(magpieHome, "agent", "models.json"), "");
      writeFileSync(join(magpieHome, "agent", "models.json"), originalModels);
      writeFileSync(
        join(magpieHome, "agent", "settings.json"),
        originalSettings,
      );
      const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
      const runWithArgs = (args: string[], extraScript = "") => {
        return spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `
            let tagsCalls = 0;
            globalThis.fetch = async () => {
              tagsCalls += 1;
              return Response.json({ models: [{ name: ${JSON.stringify(MAGPIE_MODEL.id)} }] });
            };
            process.argv = ${JSON.stringify([process.execPath, mainPath, ...args])};
            await import(${JSON.stringify(mainPath)});
            ${extraScript}
            process.stderr.write("TAGS_CALLS=" + tagsCalls + "\\n");
            `,
          ],
          {
            cwd: project,
            env: {
              PATH: process.env["PATH"],
              HOME: home,
              MAGPIE_HOME: magpieHome,
              MAGPIE_OFFLINE: "0",
              OPENAI_API_KEY: "ambient-secret",
            },
            encoding: "utf8",
            timeout: 15000,
            input: "",
          },
        );
      };

      const helpResult = runWithArgs(["--help"]);
      expect(helpResult.status, helpResult.stderr).toBe(0);
      expect(helpResult.stderr).toContain("TAGS_CALLS=0");
      expect(helpResult.stdout).toContain("MAGPIE_HOME");
      expect(helpResult.stdout).not.toContain("MAGPIE_<SETTING>");

      const piHelpResult = runWithArgs(["--pi-help"]);
      expect(piHelpResult.status, piHelpResult.stderr).toBe(0);
      expect(piHelpResult.stderr).toContain("TAGS_CALLS=0");

      expect(readFileSync(join(magpieHome, "agent", "models.json"))).toEqual(
        originalModels,
      );
      expect(readFileSync(join(magpieHome, "agent", "settings.json"))).toEqual(
        originalSettings,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20000);

  it("leaves broken project .pi/settings.json and legacy .pi/commands intact across startup", () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-shield-"));
    try {
      const home = join(directory, "home");
      const magpieHome = join(home, ".magpie");
      const project = join(directory, "project");
      const brokenSettings = Buffer.from("{not valid json");
      const legacyCommand = Buffer.from("legacy command body");
      _writeFixture(join(project, ".pi", "settings.json"), "");
      writeFileSync(join(project, ".pi", "settings.json"), brokenSettings);
      _writeFixture(join(project, ".pi", "commands", "x.md"), "");
      writeFileSync(join(project, ".pi", "commands", "x.md"), legacyCommand);
      const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
          globalThis.fetch = async () => Response.json({ models: [{ name: ${JSON.stringify(MAGPIE_MODEL.id)} }] });
          process.argv = ${JSON.stringify([process.execPath, mainPath, "--pi-help"])};
          await import(${JSON.stringify(mainPath)});
          `,
        ],
        {
          cwd: project,
          env: {
            PATH: process.env["PATH"],
            HOME: home,
            MAGPIE_HOME: magpieHome,
          },
          encoding: "utf8",
          timeout: 15000,
          input: "",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(project, ".pi", "settings.json"))).toEqual(
        brokenSettings,
      );
      expect(readFileSync(join(project, ".pi", "commands", "x.md"))).toEqual(
        legacyCommand,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20000);
});

describe("magpieModelLock", () => {
  type LockSwitchFixture = {
    sessionDir: string;
    targetCwd: string;
    packageDir: string;
    configDir: string;
    foreignSession: string;
    collidingSession: string;
  };

  function _seedLockSwitchFiles(directory: string): LockSwitchFixture {
    const sessionDir = join(directory, "sessions");
    const foreignDir = join(directory, "foreign");
    const targetCwd = join(directory, "target-cwd");
    const packageDir = join(directory, "package");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(foreignDir, { recursive: true });
    mkdirSync(targetCwd, { recursive: true });
    mkdirSync(packageDir, { recursive: true });
    const configDir = ".pi-isolated-0123456789abcdef0123456789abcdef";
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({
        name: "@earendil-works/pi-coding-agent",
        version: "1.8.0",
        bin: { pi: "dist/bundle/cli.js" },
        piConfig: { configDir },
      }),
    );
    const foreignSession = join(foreignDir, "other.jsonl");
    writeFileSync(
      foreignSession,
      `${JSON.stringify({ type: "session", id: "other", cwd: targetCwd })}\n`,
    );
    const collidingSession = join(sessionDir, "collide.jsonl");
    writeFileSync(
      collidingSession,
      `${JSON.stringify({ type: "session", id: "collide", cwd: targetCwd })}\n`,
    );
    return {
      sessionDir,
      targetCwd,
      packageDir,
      configDir,
      foreignSession,
      collidingSession,
    };
  }

  async function _assertSwitchConfinement(
    options: Readonly<{
      beforeSwitch: ((event: unknown, ctx: unknown) => unknown) | undefined;
      ctx: Record<string, unknown>;
      fixture: Readonly<LockSwitchFixture>;
    }>,
  ): Promise<void> {
    const { beforeSwitch, ctx, fixture } = options;
    const resumeEvent = (targetSessionFile: string) => {
      return {
        type: "session_before_switch",
        reason: "resume",
        targetSessionFile,
      };
    };
    expect(beforeSwitch).toBeDefined();
    expect(
      await beforeSwitch?.(resumeEvent(fixture.foreignSession), ctx),
    ).toEqual({ cancel: true });
    expect(
      await beforeSwitch?.(resumeEvent(fixture.collidingSession), ctx),
    ).toBeUndefined();
    mkdirSync(join(fixture.targetCwd, fixture.configDir));
    expect(
      await beforeSwitch?.(resumeEvent(fixture.collidingSession), ctx),
    ).toEqual({ cancel: true });
    expect(
      await beforeSwitch?.(
        { type: "session_before_switch", reason: "new" },
        ctx,
      ),
    ).toBeUndefined();
  }

  async function _assertFirstInstanceLatch(
    options: Readonly<{
      first: ReturnType<typeof _createMockPi>;
      ctx: Record<string, unknown>;
      setModel: ReturnType<typeof vi.fn>;
      notify: ReturnType<typeof vi.fn>;
      setStatus: ReturnType<typeof vi.fn>;
      abort: ReturnType<typeof vi.fn>;
    }>,
  ): Promise<void> {
    const { first, ctx } = options;
    await first.handlers.get("session_start")?.(
      { type: "session_start", reason: "resume" },
      ctx,
    );
    expect(options.notify).toHaveBeenCalled();
    expect(options.setModel).not.toHaveBeenCalled();
    expect(options.setStatus).toHaveBeenCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    const input = await first.handlers.get("input")?.(
      { type: "input", text: "hello", source: "interactive" },
      ctx,
    );
    expect(input).toEqual({ action: "handled" });
    const tool = await first.handlers.get("tool_call")?.(
      { type: "tool_call", toolCallId: "t1", toolName: "read", input: {} },
      ctx,
    );
    expect(tool).toMatchObject({ block: true });
    await first.handlers.get("before_agent_start")?.(
      { type: "before_agent_start" },
      ctx,
    );
    expect(options.abort).toHaveBeenCalled();
    await first.handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "reload" },
      ctx,
    );
    expect(options.setStatus).toHaveBeenLastCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      undefined,
    );
  }

  function _createReplacementLockContext(sessionDir: string) {
    const activeModel = _createPrescribedModel();
    const setStatus = vi.fn();
    return {
      setStatus,
      ctx: {
        mode: "rpc" as const,
        model: activeModel,
        scopedModels: [{ model: activeModel }],
        sessionManager: {
          getSessionDir: () => {
            return sessionDir;
          },
        },
        ui: { notify: vi.fn(), setStatus },
        abort: vi.fn(),
      },
    };
  }

  function _installWireRequestRecorder(): Array<{ url: string }> {
    const wireRequests: Array<{ url: string }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      wireRequests.push({ url: new URL(String(input)).pathname });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return wireRequests;
  }

  async function _assertLatchedChatBlocked(
    wireRequests: ReadonlyArray<Readonly<{ url: string }>>,
  ): Promise<void> {
    const blocked = await globalThis.fetch(
      "http://127.0.0.1:11434/v1/chat/completions",
      {
        method: "POST",
        body: JSON.stringify({
          model: MAGPIE_MODEL.id,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    );
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("x-should-retry")).toBe("false");
    expect(
      wireRequests.filter(({ url }) => {
        return url === "/v1/chat/completions";
      }),
    ).toHaveLength(0);
  }

  async function _assertReplacementRemainsLatched(
    sessionDir: string,
  ): Promise<void> {
    const second = _createMockPi(
      vi.fn(async () => {
        return true;
      }),
    );
    const wireRequests = _installWireRequestRecorder();
    magpieModelLock(second.pi);
    const replacement = _createReplacementLockContext(sessionDir);
    await second.handlers.get("session_start")?.(
      { type: "session_start", reason: "reload" },
      replacement.ctx,
    );
    expect(replacement.setStatus).toHaveBeenCalledWith(
      MAGPIE_RUNTIME_STATUS_KEY,
      expect.stringContaining("blocked"),
    );
    expect(
      await second.handlers.get("input")?.(
        { type: "input", text: "after reload", source: "rpc" },
        replacement.ctx,
      ),
    ).toEqual({ action: "handled" });
    await _assertLatchedChatBlocked(wireRequests);
    await second.handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      replacement.ctx,
    );
  }

  async function _runLockSwitchAndLatchFlow(directory: string): Promise<void> {
    const fixture = _seedLockSwitchFiles(directory);
    process.env["PI_PACKAGE_DIR"] = fixture.packageDir;
    const setModel = vi.fn(async () => {
      return false;
    });
    const first = _createMockPi(setModel);
    magpieModelLock(first.pi);
    const activeModel = _createPrescribedModel({
      baseUrl: "http://127.0.0.1:9999/v1",
    });
    const abort = vi.fn();
    const notify = vi.fn();
    const setStatus = vi.fn();
    const ctx = {
      mode: "rpc" as const,
      model: activeModel,
      scopedModels: [{ model: activeModel }],
      sessionManager: {
        getSessionDir: () => {
          return fixture.sessionDir;
        },
      },
      ui: { notify, setStatus },
      abort,
    };
    await _assertSwitchConfinement({
      beforeSwitch: first.handlers.get("session_before_switch"),
      ctx,
      fixture,
    });
    await _assertFirstInstanceLatch({
      first,
      ctx,
      setModel,
      notify,
      setStatus,
      abort,
    });
    await _assertReplacementRemainsLatched(fixture.sessionDir);
  }

  it("cancels foreign or colliding-configDir switches, publishes status, and latches failure across replacement", async () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-lock-"));
    const prevPackageDir = process.env["PI_PACKAGE_DIR"];
    const prevExitCode = process.exitCode;
    const prevFetch = globalThis.fetch;
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => {
        return true;
      });
    _resetGlobalOwner();
    try {
      await _runLockSwitchAndLatchFlow(directory);
    } finally {
      globalThis.fetch = prevFetch;
      stderrSpy.mockRestore();
      process.exitCode = prevExitCode;
      _resetGlobalOwner();
      if (prevPackageDir === undefined) {
        delete process.env["PI_PACKAGE_DIR"];
      } else {
        process.env["PI_PACKAGE_DIR"] = prevPackageDir;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
