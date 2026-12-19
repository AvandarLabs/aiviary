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

describe("cli (hidden)", () => {
  it("prints compact JSON with LF only for valid input with whitespace", () => {
    const result = runCli([
      ' \n { "k" : [ 1 , true , null ] , "s" : "x y" } \t ',
    ]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '{"k":[1,true,null],"s":"x y"}\n');
    assert.equal(result.stderr, "");
  });

  it("accepts valid falsy JSON primitives", () => {
    const result = runCli(["false"]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "false\n");
    assert.equal(result.stderr, "");
  });

  it("prints Invalid JSON to stderr only and exits 2 on malformed JSON", () => {
    const emptyArg = runCli([""]);
    assert.equal(emptyArg.status, 2);
    assert.equal(emptyArg.stdout, "");
    assert.equal(emptyArg.stderr, "Invalid JSON\n");

    const trailing = runCli(['{"a":1,}']);
    assert.equal(trailing.status, 2);
    assert.equal(trailing.stdout, "");
    assert.equal(trailing.stderr, "Invalid JSON\n");
  });

  it("prints usage to stderr only and exits 2 when argument is missing", () => {
    const result = runCli([]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Usage: cli <json>\n");
  });
});
