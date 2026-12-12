import { describe, expect, it } from "vitest";
import type { BirdBrand } from "../brand/brand.ts";
import { parseBirdRequest } from "../index.ts";
import { buildBirdHelp } from "./runBird.ts";

const BRAND: BirdBrand = {
  name: "wren",
  displayName: "Wren",
  tagline: "A small test bird.",
  art: ["(o>"],
  banner: ["WREN"],
  palette: { accent: "#ffcc00", secondary: "#00ccff" },
  workingMessage: "Hopping...",
};

describe("parseBirdRequest", () => {
  it("launches pi when there is nothing special to do", () => {
    expect(parseBirdRequest([])).toBe("launch");
    expect(parseBirdRequest(["-c", "--model", "opus"])).toBe("launch");
  });

  it("refuses model-selection flags for a bird with a locked model", () => {
    const lockedModel = { provider: "ollama", id: "inkling-2-mini-128k" };

    expect(parseBirdRequest(["--model", "openai/gpt-4o"], lockedModel)).toBe(
      "model-flag",
    );
    expect(parseBirdRequest(["--models", "openai/*"], lockedModel)).toBe(
      "model-flag",
    );
    expect(parseBirdRequest(["--provider", "openai"], lockedModel)).toBe(
      "model-flag",
    );
    expect(
      parseBirdRequest(["--", "--model", "in the prompt"], lockedModel),
    ).toBe("launch");
  });

  it("lets help win over every other argument", () => {
    expect(parseBirdRequest(["--model", "opus", "-h"])).toBe("help");
    expect(parseBirdRequest(["--pi-help", "--help"])).toBe("help");
  });

  it("ignores options that come after --, which pi reads as a message", () => {
    expect(parseBirdRequest(["--", "--help"])).toBe("launch");
  });

  it("answers the version only when it is the whole request", () => {
    expect(parseBirdRequest(["--version"])).toBe("version");
    expect(parseBirdRequest(["-v"])).toBe("version");
    expect(parseBirdRequest(["--pi-help"])).toBe("pi-help");
  });
});

describe("buildBirdHelp", () => {
  it("names the bird, its home variable, and worked examples", () => {
    const help = buildBirdHelp({
      brand: BRAND,
      packageDir: "/b",
      version: "1.0.0",
    });
    expect(help).toContain("Wren: A small test bird.");
    expect(help).toContain("wren [options]");
    expect(help).toContain("WREN_HOME");
    expect(help).toContain("WREN_<SETTING>");
    expect(help).toContain("independent agent");
    expect(help).toContain("~/.wren");
    expect(help).toContain("Examples:");
  });

  it("describes a locked model instead of advertising model selection", () => {
    const help = buildBirdHelp({
      brand: BRAND,
      packageDir: "/b",
      version: "1.0.0",
      lockedModel: { provider: "ollama", id: "inkling-2-mini-128k" },
    });

    expect(help).toContain("Fixed model: ollama/inkling-2-mini-128k");
    expect(help).not.toContain("--model <pattern>");
  });
});
