import { describe, expect, it } from "vitest";
import {
  hasRemoteIndicator,
  isTargetName,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
  normalizeDigest,
} from "../prescription.ts";

const PINNED_DIGEST =
  "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

describe("MAGPIE_MODEL", () => {
  it("freezes the prescribed loopback model contract and limits", () => {
    expect(Object.isFrozen(MAGPIE_MODEL)).toBe(true);
    expect(MAGPIE_MODEL).toEqual({
      origin: "http://127.0.0.1:11434",
      provider: "ollama",
      id: "inkling-2-mini-128k",
      digest: PINNED_DIGEST,
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "ollama",
      contextWindow: 131072,
      maxTokens: 32768,
      input: "text",
      maxTokensField: "max_tokens",
      thinking: "high",
    });
  });

  it("freezes the prescribed build definition shared across runtime checks", () => {
    expect(Object.isFrozen(MAGPIE_PRESCRIBED_BUILD)).toBe(true);
    expect(Object.isFrozen(MAGPIE_PRESCRIBED_BUILD.requiredCapabilities)).toBe(
      true,
    );
    expect(MAGPIE_PRESCRIBED_BUILD).toEqual({
      architecture: "inkling2_loop",
      quantizationLevel: "nvfp4",
      runner: "mlx",
      requiredCapabilities: ["completion", "tools", "thinking"],
    });
  });

  it("detects top-level and nested remote indicators via shared predicate", () => {
    expect(hasRemoteIndicator({ remote_host: "https://ollama.com" })).toBe(
      true,
    );
    expect(hasRemoteIndicator({ remote_model: "cloud:latest" })).toBe(true);
    expect(hasRemoteIndicator({ remoteHost: "https://ollama.com" })).toBe(true);
    expect(hasRemoteIndicator({ remoteModel: "cloud:latest" })).toBe(true);
    expect(hasRemoteIndicator({ remote: true })).toBe(true);
    expect(hasRemoteIndicator({ details: { remote: true } })).toBe(true);
    expect(
      hasRemoteIndicator({ details: { remote_host: "https://ollama.com" } }),
    ).toBe(true);
    expect(
      hasRemoteIndicator({
        remote_host: "",
        remote: false,
        details: { remote_model: "", remote: false },
      }),
    ).toBe(false);
  });
});

describe("isTargetName", () => {
  it("accepts only the exact bare ID and :latest tag", () => {
    expect(isTargetName("inkling-2-mini-128k")).toBe(true);
    expect(isTargetName("inkling-2-mini-128k:latest")).toBe(true);
  });

  it.each([
    "inkling-2-mini-128k:dev",
    "inkling-2-mini-128k:latest:latest",
    " inkling-2-mini-128k",
    "inkling-2-mini-128k ",
    "inkling-2-mini-128k:latest ",
    "\tinkling-2-mini-128k",
    "inkling-2-mini-128k\n",
    "inkling-2-mini",
    "Inkling-2-mini-128k",
    "inkling-2-mini-128k:LATEST",
    "library/inkling-2-mini-128k",
    "ollama.com/library/inkling-2-mini-128k:latest",
    "https://example.test/inkling-2-mini-128k",
    "inkling-2-mini-128k:cloud",
    "",
  ])("rejects non-target name %j", (candidate) => {
    expect(isTargetName(candidate)).toBe(false);
  });
});

describe("normalizeDigest", () => {
  it("normalizes 64 hex digits with or without a sha256 prefix", () => {
    expect(normalizeDigest(PINNED_DIGEST)).toBe(PINNED_DIGEST);
    expect(normalizeDigest(PINNED_DIGEST.toUpperCase())).toBe(PINNED_DIGEST);
    expect(normalizeDigest(`sha256:${PINNED_DIGEST}`)).toBe(PINNED_DIGEST);
    expect(normalizeDigest(`sha256:${PINNED_DIGEST.toUpperCase()}`)).toBe(
      PINNED_DIGEST,
    );
  });

  it.each([
    PINNED_DIGEST.slice(0, 63),
    `sha256:${PINNED_DIGEST.slice(0, 63)}`,
    `${PINNED_DIGEST}a`,
    `SHA256:${PINNED_DIGEST}`,
    `sha256:sha256:${PINNED_DIGEST}`,
    `sha512:${PINNED_DIGEST}`,
    `g${PINNED_DIGEST.slice(1)}`,
    ` ${PINNED_DIGEST}`,
    `${PINNED_DIGEST} `,
    `${PINNED_DIGEST}\n`,
    "",
  ])("returns undefined for malformed digest %j", (value) => {
    expect(normalizeDigest(value)).toBeUndefined();
  });
});
