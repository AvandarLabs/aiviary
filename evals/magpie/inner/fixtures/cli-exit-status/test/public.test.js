import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
  });
}

describe("cli (public)", () => {
  it("prints compact JSON to stdout and exits 0 for valid input", () => {
    const result = runCli(['{ "a": 1 }']);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '{"a":1}\n');
    assert.equal(result.stderr, "");
  });

  it("prints Invalid JSON to stderr and exits 2 for malformed input", () => {
    const result = runCli(["{bad"]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Invalid JSON\n");
  });
});
