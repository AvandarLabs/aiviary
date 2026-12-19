import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRecord } from "../src/csv.js";

describe("parseRecord (public)", () => {
  it("parses plain and quoted fields with commas", () => {
    assert.deepEqual(parseRecord('alpha,"beta,gamma",delta'), [
      "alpha",
      "beta,gamma",
      "delta",
    ]);
  });

  it("unescapes doubled quotes and keeps trailing empty fields", () => {
    assert.deepEqual(parseRecord('"say ""hi""",end,'), ['say "hi"', "end", ""]);
  });

  it("throws SyntaxError on an unclosed quote", () => {
    assert.throws(() => {
      parseRecord('"unterminated');
    }, SyntaxError);
  });
});
