import { describe, expect, it } from "vitest";
import { parseIsolatedArgs } from "../isolatedArgs.ts";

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
