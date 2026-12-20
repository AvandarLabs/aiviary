import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseIsolatedArgs, resolveLocalInputs } from "../isolatedArgs.ts";

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("resolveLocalInputs", () => {
  it("resolves explicit local paths and tilde while preserving literals and order", async () => {
    const cwd = await _makeTempDir("iso-args-cwd-");
    const userHome = await _makeTempDir("iso-args-home-");
    const promptDir = await _makeTempDir("iso-args-prompts-");

    const extFile = join(cwd, "my-ext.ts");
    const skillDir = join(userHome, "skills", "demo");
    const skillFile = join(skillDir, "SKILL.md");
    const templateFile = join(cwd, "tpl.md");
    const themeFile = join(userHome, "custom-theme.json");
    const sysFile = join(cwd, "sys.md");
    const noteFile = join(userHome, "note.md");
    const postFile = join(cwd, "post.txt");

    await mkdir(skillDir, { recursive: true });
    await writeFile(extFile, "export default function () {}\n");
    await writeFile(skillFile, "# demo\n");
    await writeFile(templateFile, "template\n");
    await writeFile(themeFile, JSON.stringify({ name: "custom-dark" }));
    await writeFile(sysFile, "system prompt file\n");
    await writeFile(noteFile, "note\n");
    await writeFile(postFile, "post\n");

    const inputArgs = [
      "-e",
      "./my-ext.ts",
      "--skill",
      "~/skills/demo/SKILL.md",
      "--prompt-template",
      "tpl.md",
      "--theme",
      "~/custom-theme.json",
      "--use-theme",
      "custom-dark",
      "--system-prompt",
      "sys.md",
      "--append-system-prompt",
      "Literal extra guidance",
      "-p",
      "@~/note.md",
      "summarize this",
      "--",
      "@./post.txt",
      "--not-a-flag",
    ];
    const snapshot = [...inputArgs];
    const resolved = await resolveLocalInputs({
      args: inputArgs,
      cwd,
      userHome,
      promptDir,
    });

    expect(inputArgs).toEqual(snapshot);
    expect(resolved).toEqual([
      "-e",
      extFile,
      "--skill",
      skillFile,
      "--prompt-template",
      templateFile,
      "--theme",
      themeFile,
      "--use-theme",
      "custom-dark",
      "--system-prompt",
      sysFile,
      "--append-system-prompt",
      "Literal extra guidance",
      "-p",
      `@${noteFile}`,
      "summarize this",
      "--",
      `@${postFile}`,
      "--not-a-flag",
    ]);

    // Single-skill directory resolves strictly to its SKILL.md and reversed
    // --use-theme passes.
    const singleSkillAndTheme = await resolveLocalInputs({
      args: [
        "--skill",
        "~/skills/demo",
        "--use-theme",
        "custom-dark",
        "--theme",
        "~/custom-theme.json",
      ],
      cwd,
      userHome,
    });
    expect(singleSkillAndTheme).toEqual([
      "--skill",
      skillFile,
      "--use-theme",
      "custom-dark",
      "--theme",
      themeFile,
    ]);

    // Subsequent call carries no prior selection (e.g. previous --theme name).
    await expect(
      resolveLocalInputs({
        args: ["--use-theme", "custom-dark"],
        cwd,
        userHome,
      }),
    ).rejects.toThrow(/theme/i);
  });

  it("materializes literal prompts colliding with --agent-dir into a private file", async () => {
    const cwd = await _makeTempDir("iso-args-collide-cwd-");
    const userHome = await _makeTempDir("iso-args-collide-home-");
    const promptDir = await _makeTempDir("iso-args-collide-prompts-");

    const parsed = parseIsolatedArgs([
      "--system-prompt",
      "--agent-dir",
      "--append-system-prompt",
      "--agent-dir",
      "hello",
    ]);
    expect(parsed.request).toBe("launch");

    const resolved = await resolveLocalInputs({
      args: parsed.args,
      cwd,
      userHome,
      promptDir,
    });
    expect(resolved[0]).toBe("--system-prompt");
    expect(resolved[1]).not.toBe("--agent-dir");
    expect(resolved[2]).toBe("--append-system-prompt");
    expect(resolved[3]).not.toBe("--agent-dir");
    expect(resolved[4]).toBe("hello");
    expect(await readFile(resolved[1] ?? "", "utf8")).toBe("--agent-dir");
    expect(await readFile(resolved[3] ?? "", "utf8")).toBe("--agent-dir");
    expect((await lstat(resolved[1] ?? "")).mode & 0o777).toBe(0o600);

    await expect(
      resolveLocalInputs({
        args: ["--system-prompt", "--agent-dir"],
        cwd,
        userHome,
      }),
    ).rejects.toThrow(/agent-dir/i);
  });

  it("rejects nonlocal package specifiers and implicit sibling directories", async () => {
    const cwd = await _makeTempDir("iso-args-reject-cwd-");
    const userHome = await _makeTempDir("iso-args-reject-home-");

    const extPkgDir = join(cwd, "ext-pkg");
    await mkdir(join(extPkgDir, "skills"), { recursive: true });
    await writeFile(join(extPkgDir, "index.ts"), "export default () => {};\n");
    const skillsCollection = join(cwd, "skills");
    await mkdir(join(skillsCollection, "a"), { recursive: true });
    await mkdir(join(skillsCollection, "b"), { recursive: true });
    await writeFile(join(skillsCollection, "a", "SKILL.md"), "# a\n");
    await writeFile(join(skillsCollection, "b", "SKILL.md"), "# b\n");
    const themesDir = join(cwd, "themes");
    await mkdir(themesDir);
    await writeFile(join(themesDir, "a.json"), JSON.stringify({ name: "a" }));

    const badCases = [
      ["-e", "npm:@evil/ext"],
      ["-e", "git:https://example.com/repo.git"],
      ["-e", "github:org/repo"],
      ["-e", "https://example.com/ext.ts"],
      ["-e", "ssh://git@example.com/repo.git"],
      ["-e", "builtin:mcp"],
      ["-e", "git@github.com:org/repo.git"],
      ["-e", "@scope/pkg"],
      ["-e", "./ext-pkg"],
      ["--skill", "npm:some-skill"],
      ["--skill", "./skills"],
      ["--theme", "./themes"],
      ["--prompt-template", "./themes"],
      ["--use-theme", "unloaded-theme"],
      ["--use-theme", "dark/"],
      ["--use-theme", "/dark"],
      ["--use-theme", " / "],
      ["--use-theme", "dark/light/system"],
      ["--use-theme", " dark "],
      ["--use-theme", ""],
    ];
    await Promise.all(
      badCases.map(async (args) => {
        await expect(
          resolveLocalInputs({ args, cwd, userHome }),
          `expected rejection for ${JSON.stringify(args)}`,
        ).rejects.toThrow();
      }),
    );

    expect(
      await resolveLocalInputs({
        args: ["--use-theme", "system"],
        cwd,
        userHome,
      }),
    ).toEqual(["--use-theme", "system"]);
    expect(
      await resolveLocalInputs({
        args: ["--use-theme", "light / dark"],
        cwd,
        userHome,
      }),
    ).toEqual(["--use-theme", "light / dark"]);
    expect(
      await resolveLocalInputs({
        args: ["--use-theme", " system / dark "],
        cwd,
        userHome,
      }),
    ).toEqual(["--use-theme", " system / dark "]);
  });

  it("keeps file:// URLs as literal text for system prompt flags", async () => {
    const cwd = await _makeTempDir("iso-args-fileurl-cwd-");
    const userHome = await _makeTempDir("iso-args-fileurl-home-");
    const promptFile = join(cwd, "sys.md");
    await writeFile(promptFile, "should not resolve via file URL\n");
    const fileUrl = pathToFileURL(promptFile).href;

    const resolved = await resolveLocalInputs({
      args: ["--system-prompt", fileUrl, "--append-system-prompt", fileUrl],
      cwd,
      userHome,
    });
    expect(resolved).toEqual([
      "--system-prompt",
      fileUrl,
      "--append-system-prompt",
      fileUrl,
    ]);
  });

  it("cleans up materialized prompt files if a later token or theme fails validation", async () => {
    const cwd = await _makeTempDir("iso-args-cleanup-cwd-");
    const userHome = await _makeTempDir("iso-args-cleanup-home-");
    const promptDir = await _makeTempDir("iso-args-cleanup-prompts-");

    await expect(
      resolveLocalInputs({
        args: [
          "--system-prompt",
          "--agent-dir",
          "--use-theme",
          "no-such-theme",
        ],
        cwd,
        userHome,
        promptDir,
      }),
    ).rejects.toThrow(/theme/i);
    expect(await readdir(promptDir)).toEqual([]);

    await expect(
      resolveLocalInputs({
        args: ["--system-prompt", "--agent-dir", "-e", "./missing-ext.ts"],
        cwd,
        userHome,
        promptDir,
      }),
    ).rejects.toThrow(/does not exist/i);
    expect(await readdir(promptDir)).toEqual([]);
  });
});
