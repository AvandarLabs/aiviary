import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterDates } from "../src/filter.js";

describe("filterDates (public)", () => {
  it("keeps dates inclusively between start and end in order", () => {
    const input = ["2024-01-12", "2024-01-05", "2024-01-01", "2024-01-10"];
    const result = filterDates(input, "2024-01-01", "2024-01-10");
    assert.deepEqual(result, ["2024-01-05", "2024-01-01", "2024-01-10"]);
  });

  it("does not mutate the input array", () => {
    const input = ["2024-06-03", "2024-06-01"];
    const snapshot = [...input];
    filterDates(input, "2024-06-01", "2024-06-02");
    assert.deepEqual(input, snapshot);
  });
});
