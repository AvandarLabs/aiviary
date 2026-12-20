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

describe("Magpie Legacy's skill discovery", () => {
  it("loads explicitly selected skills without discovering machine, home or project skills", () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-skills-"));
    try {
      const home = join(directory, "home");
      const magpieHome = join(home, ".magpie-legacy");
      const project = join(directory, "project");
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
      const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));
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
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
          globalThis.fetch = async () => Response.json({ models: [{ name: ${JSON.stringify(MAGPIE_MODEL.id)} }] });
          process.argv = ${JSON.stringify([process.execPath, mainPath, ...args])};
          await import(${JSON.stringify(mainPath)});
        `,
        ],
        {
          cwd: project,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            MAGPIE_LEGACY_HOME: magpieHome,
            MAGPIE_LEGACY_OFFLINE: "1",
          },
          encoding: "utf8",
          timeout: 15000,
          input: "",
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const prompt = readFileSync(promptPath, "utf8");
      expect(prompt).toContain("explicit-probe");
      expect(prompt).not.toContain("global-probe");
      expect(prompt).not.toContain("home-probe");
      expect(prompt).not.toContain("project-probe");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 20000);

  it("starts without reading or modifying persistent models.json and skips tags on help", () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-iso-main-"));
    try {
      const home = join(directory, "home");
      const magpieHome = join(home, ".magpie-legacy");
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
              MAGPIE_LEGACY_HOME: magpieHome,
              MAGPIE_LEGACY_OFFLINE: "0",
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
      expect(helpResult.stdout).toContain("MAGPIE_LEGACY_HOME");
      expect(helpResult.stdout).not.toContain("MAGPIE_LEGACY_<SETTING>");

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
      const magpieHome = join(home, ".magpie-legacy");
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
            MAGPIE_LEGACY_HOME: magpieHome,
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
  it("cancels foreign or colliding-configDir switches and blocks unavailable generation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-lock-"));
    const prevPackageDir = process.env["PI_PACKAGE_DIR"];
    try {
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

      process.env["PI_PACKAGE_DIR"] = packageDir;
      const handlers = new Map<
        string,
        (event: unknown, ctx: unknown) => unknown
      >();
      const setModel = vi.fn(async () => {
        return false;
      });
      // Third-party ExtensionAPI has dozens of methods unused by this hook.
      const fakePi = {
        on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
          handlers.set(event, handler);
          return () => {};
        },
        setModel,
      } as unknown as ExtensionAPI;

      magpieModelLock(fakePi);

      const abort = vi.fn();
      const notify = vi.fn();
      const ctx = {
        model: { provider: "openai", id: "gpt-4o" },
        scopedModels: [],
        sessionManager: {
          getSessionDir: () => {
            return sessionDir;
          },
        },
        ui: { notify },
        abort,
      };

      const beforeSwitch = handlers.get("session_before_switch");
      expect(beforeSwitch).toBeDefined();
      expect(
        await beforeSwitch?.(
          {
            type: "session_before_switch",
            reason: "resume",
            targetSessionFile: foreignSession,
          },
          ctx,
        ),
      ).toEqual({ cancel: true });

      expect(
        await beforeSwitch?.(
          {
            type: "session_before_switch",
            reason: "resume",
            targetSessionFile: collidingSession,
          },
          ctx,
        ),
      ).toBeUndefined();

      mkdirSync(join(targetCwd, configDir));
      expect(
        await beforeSwitch?.(
          {
            type: "session_before_switch",
            reason: "resume",
            targetSessionFile: collidingSession,
          },
          ctx,
        ),
      ).toEqual({ cancel: true });

      expect(
        await beforeSwitch?.(
          { type: "session_before_switch", reason: "new" },
          ctx,
        ),
      ).toBeUndefined();

      const sessionStart = handlers.get("session_start");
      await sessionStart?.({ type: "session_start", reason: "resume" }, ctx);
      expect(notify).toHaveBeenCalled();

      const inputHandler = handlers.get("input");
      expect(
        await inputHandler?.(
          { type: "input", text: "hello", source: "interactive" },
          ctx,
        ),
      ).toEqual({ action: "handled" });

      const beforeAgentStart = handlers.get("before_agent_start");
      await beforeAgentStart?.({ type: "before_agent_start" }, ctx);
      expect(abort).toHaveBeenCalled();
    } finally {
      if (prevPackageDir === undefined) {
        delete process.env["PI_PACKAGE_DIR"];
      } else {
        process.env["PI_PACKAGE_DIR"] = prevPackageDir;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
