import { describe, expect, it, vi } from "vitest";
import { MAGPIE_MODEL } from "../prescription/prescription.ts";
import { isLockedModel, restoreMagpieModel } from "./restoreMagpieModel.ts";
import type { LockedModelCandidate } from "./restoreMagpieModel.ts";

function _createLockedModel(
  overrides: Readonly<Partial<LockedModelCandidate>> = {},
): LockedModelCandidate {
  return {
    provider: MAGPIE_MODEL.provider,
    id: MAGPIE_MODEL.id,
    api: MAGPIE_MODEL.api,
    baseUrl: MAGPIE_MODEL.baseUrl,
    contextWindow: MAGPIE_MODEL.contextWindow,
    maxTokens: MAGPIE_MODEL.maxTokens,
    input: [MAGPIE_MODEL.input],
    compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
    ...overrides,
  };
}

const LOCKED_MODEL = _createLockedModel();

const FOREIGN_MODEL: LockedModelCandidate = {
  provider: "openai",
  id: "gpt-4o",
  api: "openai-completions",
  baseUrl: "https://api.openai.com/v1",
  contextWindow: 128_000,
  maxTokens: 16_384,
  input: ["text", "image"],
  compat: { maxTokensField: "max_tokens" },
};

describe("isLockedModel", () => {
  it("accepts the exact prescribed local model contract", () => {
    expect(isLockedModel(LOCKED_MODEL)).toBe(true);
  });

  it("rejects undefined and every single-field contract drift", () => {
    expect(isLockedModel(undefined)).toBe(false);
    expect(isLockedModel(_createLockedModel({ provider: "openai" }))).toBe(
      false,
    );
    expect(isLockedModel(_createLockedModel({ id: "other-model" }))).toBe(
      false,
    );
    expect(isLockedModel(_createLockedModel({ api: "openai-responses" }))).toBe(
      false,
    );
    expect(
      isLockedModel(
        _createLockedModel({ baseUrl: "http://127.0.0.1:11435/v1" }),
      ),
    ).toBe(false);
    expect(
      isLockedModel(
        _createLockedModel({ baseUrl: "http://localhost:11434/v1" }),
      ),
    ).toBe(false);
    expect(isLockedModel(_createLockedModel({ contextWindow: 65_536 }))).toBe(
      false,
    );
    expect(isLockedModel(_createLockedModel({ maxTokens: 16_384 }))).toBe(
      false,
    );
    expect(isLockedModel(_createLockedModel({ input: [] }))).toBe(false);
    expect(
      isLockedModel(_createLockedModel({ input: ["text", "image"] })),
    ).toBe(false);
    expect(isLockedModel(_createLockedModel({ compat: undefined }))).toBe(
      false,
    );
    expect(isLockedModel(_createLockedModel({ compat: {} }))).toBe(false);
    expect(
      isLockedModel(
        _createLockedModel({
          compat: { maxTokensField: "max_completion_tokens" },
        }),
      ),
    ).toBe(false);
    expect(
      isLockedModel(
        _createLockedModel({
          compat: {
            maxTokensField: MAGPIE_MODEL.maxTokensField,
            supportsReasoningEffort: true,
          },
        }),
      ),
    ).toBe(false);
  });
});

describe("restoreMagpieModel", () => {
  it("restores the only configured model after a selection change", async () => {
    let activeModel: LockedModelCandidate | undefined = FOREIGN_MODEL;
    const setModel = vi.fn(async (model: LockedModelCandidate) => {
      activeModel = model;
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("restored");
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith(LOCKED_MODEL);
  });

  it("does not change a session already using the fixed model", async () => {
    const activeModel: LockedModelCandidate = LOCKED_MODEL;
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("locked");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("reports when the fixed model is not selectable", async () => {
    const activeModel: LockedModelCandidate = FOREIGN_MODEL;
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("unavailable");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("reports when pi refuses the fixed model", async () => {
    const activeModel: LockedModelCandidate = FOREIGN_MODEL;
    const setModel = vi.fn(async () => {
      return false;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("unavailable");
    expect(setModel).toHaveBeenCalledWith(LOCKED_MODEL);
  });

  it("restores from a wrong-endpoint model with the same ID when a valid candidate exists", async () => {
    let activeModel: LockedModelCandidate | undefined = _createLockedModel({
      baseUrl: "http://127.0.0.1:9999/v1",
    });
    const setModel = vi.fn(async (model: LockedModelCandidate) => {
      activeModel = model;
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [
        { model: _createLockedModel({ baseUrl: "http://127.0.0.1:9999/v1" }) },
        { model: LOCKED_MODEL },
      ],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("restored");
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith(LOCKED_MODEL);
  });

  it("rejects same-ID candidates with drifted endpoint, API, limits, or compat", async () => {
    const drifted = _createLockedModel({
      baseUrl: "http://127.0.0.1:9999/v1",
    });
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: drifted,
      availableModels: [{ model: drifted }],
      setModel,
      getCurrentModel: () => {
        return drifted;
      },
    });

    expect(result).toBe("unavailable");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("reports unavailable when setModel rejects", async () => {
    const activeModel: LockedModelCandidate = FOREIGN_MODEL;
    const setModel = vi.fn(async () => {
      throw new Error("No API key for ollama/inkling-2-mini-128k");
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("unavailable");
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it("reports unavailable when setModel lies about success without updating active model", async () => {
    const activeModel: LockedModelCandidate = FOREIGN_MODEL;
    const setModel = vi.fn(async () => {
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("unavailable");
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it("reports unavailable when active model drifts after setModel returns true", async () => {
    let activeModel: LockedModelCandidate | undefined = FOREIGN_MODEL;
    const setModel = vi.fn(async () => {
      activeModel = _createLockedModel({ contextWindow: 65_536 });
      return true;
    });
    const result = await restoreMagpieModel({
      currentModel: activeModel,
      availableModels: [{ model: LOCKED_MODEL }],
      setModel,
      getCurrentModel: () => {
        return activeModel;
      },
    });

    expect(result).toBe("unavailable");
    expect(setModel).toHaveBeenCalledTimes(1);
  });
});
