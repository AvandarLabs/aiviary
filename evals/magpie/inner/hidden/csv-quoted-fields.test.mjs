import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRecord } from "../src/csv.js";

describe("parseRecord (hidden)", () => {
  it("parses mixed plain, quoted comma, doubled quote, and trailing empty fields", () => {
    assert.deepEqual(parseRecord('a,"b,c","d""e",'), ["a", "b,c", 'd"e', ""]);
  });

  it("handles empty lines, empty fields, and quoted literal quotes", () => {
    assert.deepEqual(parseRecord(""), [""]);
    assert.deepEqual(parseRecord(","), ["", ""]);
    assert.deepEqual(parseRecord('"",",",""""'), ["", ",", '"']);
  });

  it("rejects unclosed quoted fields with SyntaxError", () => {
    assert.throws(() => {
      parseRecord('"oops');
    }, SyntaxError);
    assert.throws(() => {
      parseRecord('ok,"still open""');
    }, SyntaxError);
  });
});
