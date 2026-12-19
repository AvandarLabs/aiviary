import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterDates } from "../src/filter.js";

describe("filterDates (hidden)", () => {
  it("includes both endpoints and excludes immediate neighbors", () => {
    const input = [
      "2023-12-31",
      "2024-01-01",
      "2024-02-15",
      "2024-03-05",
      "2024-03-06",
    ];
    assert.deepEqual(filterDates(input, "2024-01-01", "2024-03-05"), [
      "2024-01-01",
      "2024-02-15",
      "2024-03-05",
    ]);
  });

  it("supports same-day leap-day range 2024-02-29", () => {
    const input = ["2024-02-28", "2024-02-29", "2024-03-01", "2024-02-29"];
    assert.deepEqual(filterDates(input, "2024-02-29", "2024-02-29"), [
      "2024-02-29",
      "2024-02-29",
    ]);
  });

  it("preserves unsorted order and accepts frozen arrays", () => {
    const input = Object.freeze([
      "2025-07-04",
      "2025-07-01",
      "2025-07-03",
      "2025-06-30",
      "2025-07-02",
    ]);
    const result = filterDates(input, "2025-07-01", "2025-07-03");
    assert.deepEqual(result, ["2025-07-01", "2025-07-03", "2025-07-02"]);
    assert.notEqual(result, input);
  });
});
