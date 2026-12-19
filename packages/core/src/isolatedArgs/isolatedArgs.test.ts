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
import { parseIsolatedArgs, resolveLocalInputs } from "./isolatedArgs.ts";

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

describe("parseIsolatedArgs", () => {
  it("distinguishes option values from the real delimiter", () => {
    expect(parseIsolatedArgs(["--name", "--", "--model=x"]).request).toBe(
      "model-flag",
    );
    expect(parseIsolatedArgs(["-a", "--", "--provider", "x"]).args).toEqual([
      "--",
      "--provider",
      "x",
    ]);

    expect(parseIsolatedArgs(["-n", "--", "-h"]).request).toBe("help");
    expect(parseIsolatedArgs(["--name", "--", "-a", "hello"])).toEqual({
      request: "launch",
      args: ["--name", "--", "hello"],
    });
    expect(parseIsolatedArgs(["--approve", "--", "-a", "--approve"])).toEqual({
      request: "launch",
      args: ["--", "-a", "--approve"],
    });
    expect(parseIsolatedArgs(["--", "--help"])).toEqual({
      request: "launch",
      args: ["--", "--help"],
    });
    expect(parseIsolatedArgs(["--name", "--help"])).toEqual({
      request: "launch",
      args: ["--name", "--help"],
    });
  });

  it("enforces help, engine help, version, and locked-flag precedence", () => {
    expect(parseIsolatedArgs(["--pi-help", "-h"]).request).toBe("help");
    expect(parseIsolatedArgs(["--model", "x", "--help"]).request).toBe("help");
    expect(parseIsolatedArgs(["--agent-dir", "/x", "--help"]).request).toBe(
      "help",
    );
    expect(parseIsolatedArgs(["--model=x", "--pi-help"]).request).toBe(
      "pi-help",
    );
    expect(parseIsolatedArgs(["--agent-dir=/x", "--pi-help"]).request).toBe(
      "pi-help",
    );
    expect(parseIsolatedArgs(["-v"]).request).toBe("version");
    expect(parseIsolatedArgs(["--version"]).request).toBe("version");
    expect(parseIsolatedArgs(["-v", "extra"]).request).toBe("launch");
    expect(parseIsolatedArgs(["--version", "--", "hi"]).request).toBe("launch");

    // --model consumes --help as its value, so --help is not a real help flag.
    expect(parseIsolatedArgs(["--model", "--help"]).request).toBe("model-flag");
    expect(parseIsolatedArgs(["--model"]).request).toBe("model-flag");
    expect(parseIsolatedArgs(["--models"]).request).toBe("model-flag");
    expect(parseIsolatedArgs(["--provider"]).request).toBe("model-flag");
    expect(parseIsolatedArgs(["--provider=openai"]).request).toBe("model-flag");
    expect(parseIsolatedArgs(["--models=a,b"]).request).toBe("model-flag");
    expect(
      parseIsolatedArgs(["--model", "x", "--agent-dir", "/x"]).request,
    ).toBe("model-flag");
  });

  it("mirrors optional print and list-models operands and conditional options", () => {
    expect(parseIsolatedArgs(["-p", "---not-a-flag"])).toEqual({
      request: "launch",
      args: ["-p", "---not-a-flag"],
    });
    expect(parseIsolatedArgs(["-p", "--model=x"]).request).toBe("model-flag");
    expect(parseIsolatedArgs(["--print", "--", "--model=x"])).toEqual({
      request: "launch",
      args: ["--print", "--", "--model=x"],
    });
    expect(
      parseIsolatedArgs(["--list-models", "ollama", "--model=x"]).request,
    ).toBe("model-flag");
    expect(parseIsolatedArgs(["--list-models", "--help"]).request).toBe("help");
    expect(parseIsolatedArgs(["--list-models", "--", "--model=x"])).toEqual({
      request: "launch",
      args: ["--list-models", "--", "--model=x"],
    });
    // --mode does not consume values starting with '-'.
    expect(parseIsolatedArgs(["--mode", "--help"]).request).toBe("help");
    expect(parseIsolatedArgs(["--mode", "--model=x"]).request).toBe(
      "model-flag",
    );
    expect(parseIsolatedArgs(["--mode", "json"])).toEqual({
      request: "launch",
      args: ["--mode", "json"],
    });
  });

  it("rejects redirects with split, equals, missing, and early-scan value positions", () => {
    const forbiddenCases = [
      ["--agent-dir", "/tmp/x"],
      ["--agent-dir=/tmp/x"],
      ["--agent-dir"],
      ["--agent-dir", "--help"],
      ["--name", "--", "--agent-dir", "/tmp/x"],
      ["--name", "--agent-dir"],
      ["-n", "--agent-dir", "/tmp/x"],
      ["--session-dir", "/tmp/s"],
      ["--session-dir=/tmp/s"],
      ["--session-dir"],
      ["--session-dir", "--help"],
      ["--api-key", "secret"],
      ["--api-key=secret"],
      ["--api-key"],
      ["--api-key", "--help"],
      ["--approve=true"],
      ["--extension=npm:evil"],
      ["--skill=./a"],
      ["auth", "login"],
      ["auth", "print-api-key"],
      ["config"],
      ["install", "npm:foo"],
      ["remove", "npm:foo"],
      ["uninstall", "npm:foo"],
      ["update"],
      ["list"],
      ["mcp"],
      ["-a", "install", "npm:foo"],
      ["-e", "npm:evil"],
      ["--extension", "https://example.com/ext.ts"],
      ["--skill", "github:org/repo"],
      ["--theme", "git@github.com:org/repo.git"],
    ];
    forbiddenCases.forEach((argv) => {
      expect(
        () => {
          return parseIsolatedArgs(argv);
        },
        `expected rejection for ${JSON.stringify(argv)}`,
      ).toThrow();
    });

    // Prompt text resembling a subcommand after `--` or `-p` stays allowed.
    expect(parseIsolatedArgs(["--", "install", "foo"]).args).toEqual([
      "--",
      "install",
      "foo",
    ]);
    expect(parseIsolatedArgs(["-p", "list"]).args).toEqual(["-p", "list"]);
    expect(parseIsolatedArgs(["--", "--agent-dir", "/tmp/x"]).args).toEqual([
      "--",
      "--agent-dir",
      "/tmp/x",
    ]);
  });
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

    // Single-skill directory resolves strictly to its SKILL.md and reversed --use-theme passes.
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
