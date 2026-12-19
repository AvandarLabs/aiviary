import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dedupe } from "../src/dedupe.js";

describe("dedupe (public)", () => {
  it("keeps the first record for duplicate IDs in order", () => {
    const input = [
      { id: "a", label: "first-a" },
      { id: "b", label: "only-b" },
      { id: "a", label: "second-a" },
    ];
    assert.deepEqual(dedupe(input), [
      { id: "a", label: "first-a" },
      { id: "b", label: "only-b" },
    ]);
  });

  it("handles an empty array", () => {
    assert.deepEqual(dedupe([]), []);
  });
});
