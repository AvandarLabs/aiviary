import { describe, expect, it, vi } from "vitest";
import { restoreMagpieModel } from "./restoreMagpieModel.ts";

const LOCKED_MODEL = {
  provider: "ollama",
  id: "inkling-2-mini-128k",
};

describe("restoreMagpieModel", () => {
  it("restores the only configured model after a selection change", async () => {
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: { provider: "openai", id: "gpt-4o" },
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
    });

    expect(result).toBe("restored");
    expect(setModel).toHaveBeenCalledWith(LOCKED_MODEL);
  });

  it("does not change a session already using the fixed model", async () => {
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: LOCKED_MODEL,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
    });

    expect(result).toBe("locked");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("reports when the fixed model is not selectable", async () => {
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: { provider: "openai", id: "gpt-4o" },
      availableModels: [],
      setModel,
    });

    expect(result).toBe("unavailable");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("reports when pi refuses the fixed model", async () => {
    const setModel = vi.fn(async () => {
      return false;
    });
    const result = await restoreMagpieModel({
      currentModel: { provider: "openai", id: "gpt-4o" },
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
    });

    expect(result).toBe("unavailable");
    expect(setModel).toHaveBeenCalledWith(LOCKED_MODEL);
  });
});
