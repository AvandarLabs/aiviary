import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dedupe } from "../src/dedupe.js";

describe("dedupe (hidden)", () => {
  it("keeps nonadjacent numeric and string IDs distinct with first winning", () => {
    const firstNum = Object.freeze({ id: 1, tag: "num-first" });
    const strOne = Object.freeze({ id: "1", tag: "str-first" });
    const secondNum = Object.freeze({ id: 1, tag: "num-second" });
    const other = Object.freeze({ id: 2, tag: "two" });
    const input = Object.freeze([firstNum, strOne, other, secondNum]);
    const result = dedupe(input);
    assert.deepEqual(result, [firstNum, strOne, other]);
    assert.equal(result[0], firstNum);
    assert.equal(result[1], strOne);
    assert.equal(result[2], other);
  });

  it("returns a fresh empty array for empty frozen input", () => {
    const input = Object.freeze([]);
    const result = dedupe(input);
    assert.deepEqual(result, []);
    assert.notEqual(result, input);
  });

  it("preserves original order across multiple nonadjacent repeats", () => {
    const input = Object.freeze([
      Object.freeze({ id: "z", order: 1 }),
      Object.freeze({ id: "a", order: 2 }),
      Object.freeze({ id: "m", order: 3 }),
      Object.freeze({ id: "a", order: 4 }),
      Object.freeze({ id: "z", order: 5 }),
    ]);
    assert.deepEqual(dedupe(input), [
      { id: "z", order: 1 },
      { id: "a", order: 2 },
      { id: "m", order: 3 },
    ]);
  });
});
