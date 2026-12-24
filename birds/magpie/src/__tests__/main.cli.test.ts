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
import { describe, expect, it } from "vitest";
import { MAGPIE_MODEL } from "../model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { createCliFixture } from "../runtime/__tests__/cliFixture/createCliFixture.ts";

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
      const mainPath = fileURLToPath(new URL("../main.ts", import.meta.url));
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
      const mainPath = fileURLToPath(new URL("../main.ts", import.meta.url));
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

  it("lazy-loads planning modules so ordinary --version and --help invocations never import runPlanning or store", () => {
    const mainPath = fileURLToPath(new URL("../main.ts", import.meta.url));
    const runProbe = (args: string[]) => {
      return spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
          import { registerHooks } from "node:module";
          const loadedUrls = [];
          registerHooks({
            resolve(specifier, context, nextResolve) {
              const resolved = nextResolve(specifier, context);
              loadedUrls.push(resolved.url);
              return resolved;
            },
          });
          process.argv = ${JSON.stringify([process.execPath, mainPath, ...args])};
          await import(${JSON.stringify(mainPath)});
          process.stderr.write("LOADED_PLANNING=" + JSON.stringify(loadedUrls.filter((u) => u.includes("/planning/"))) + "\\n");
          `,
        ],
        {
          env: {
            PATH: process.env["PATH"],
            HOME: process.env["HOME"],
          },
          encoding: "utf8",
          timeout: 15_000,
          input: "",
        },
      );
    };

    const versionResult = runProbe(["--version"]);
    expect(versionResult.status, versionResult.stderr).toBe(0);
    expect(versionResult.stdout).toMatch(/^magpie \d+\.\d+\.\d+ \(pi .+\)\n$/);
    const versionLoadedMatch = /LOADED_PLANNING=(\[.*\])/.exec(
      versionResult.stderr,
    );
    expect(versionLoadedMatch).not.toBeNull();
    const versionLoaded = JSON.parse(
      versionLoadedMatch?.[1] ?? "[]",
    ) as string[];
    expect(
      versionLoaded.some((url) => {
        return (
          url.includes("/planning/runPlanning/") ||
          url.includes("/planning/store/") ||
          url.includes("/planning/args/")
        );
      }),
    ).toBe(false);

    const helpResult = runProbe(["--help"]);
    expect(helpResult.status, helpResult.stderr).toBe(0);
    expect(helpResult.stdout).toContain("MAGPIE_HOME");
    const helpLoadedMatch = /LOADED_PLANNING=(\[.*\])/.exec(helpResult.stderr);
    expect(helpLoadedMatch).not.toBeNull();
    const helpLoaded = JSON.parse(helpLoadedMatch?.[1] ?? "[]") as string[];
    expect(
      helpLoaded.some((url) => {
        return (
          url.includes("/planning/runPlanning/") ||
          url.includes("/planning/store/") ||
          url.includes("/planning/args/")
        );
      }),
    ).toBe(false);

    // Even importing `argsHelpers.ts` directly must not eagerly load `store/`.
    const argsPath = fileURLToPath(
      new URL("../planning/args/argsHelpers/argsHelpers.ts", import.meta.url),
    );
    const argsProbe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
        import { registerHooks } from "node:module";
        const loadedUrls = [];
        registerHooks({
          resolve(specifier, context, nextResolve) {
            const resolved = nextResolve(specifier, context);
            loadedUrls.push(resolved.url);
            return resolved;
          },
        });
        await import(${JSON.stringify(argsPath)});
        process.stderr.write("ARGS_LOADED=" + JSON.stringify(loadedUrls.filter((u) => u.includes("/planning/"))) + "\\n");
        `,
      ],
      {
        env: { PATH: process.env["PATH"], HOME: process.env["HOME"] },
        encoding: "utf8",
        timeout: 15_000,
        input: "",
      },
    );
    expect(argsProbe.status, argsProbe.stderr).toBe(0);
    const argsLoadedMatch = /ARGS_LOADED=(\[.*\])/.exec(argsProbe.stderr);
    expect(argsLoadedMatch).not.toBeNull();
    const argsLoaded = JSON.parse(argsLoadedMatch?.[1] ?? "[]") as string[];
    expect(
      argsLoaded.some((url) => {
        return (
          url.includes("/planning/store/") ||
          url.includes("/planning/runPlanning/")
        );
      }),
    ).toBe(false);
  }, 20000);
});
