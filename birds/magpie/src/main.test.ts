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

describe("Magpie's skill discovery", () => {
  it("loads explicitly selected skills without discovering machine, home or project skills", () => {
    const directory = mkdtempSync(join(tmpdir(), "magpie-skills-"));
    try {
      const home = join(directory, "home");
      const magpieHome = join(home, ".magpie");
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
            MAGPIE_HOME: magpieHome,
            MAGPIE_OFFLINE: "1",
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
});
