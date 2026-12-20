import { describe, expect, it } from "vitest";
import {
  hasRemoteIndicator,
  isTargetName,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
  normalizeDigest,
  selectTarget,
} from "./prescription.ts";

const PINNED_DIGEST =
  "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";
const WRONG_BYTES_DIGEST =
  "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b1";
const UNRELATED_DIGEST =
  "1111111111111111111111111111111111111111111111111111111111111111";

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

describe("selectTarget", () => {
  it("matches the bare ID with the exact pinned digest", () => {
    const row = {
      name: "inkling-2-mini-128k",
      digest: PINNED_DIGEST,
      size: 20_188_097_699,
    };

    const result = selectTarget([row]);

    expect(result).toEqual({
      status: "matched",
      target: {
        row,
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
      },
      others: [],
    });
  });

  it("matches :latest with a sha256-prefixed uppercase digest and ignores well-formed unrelated rows", () => {
    const unrelatedLocal = {
      name: "gemma3:4b",
      model: "gemma3:4b",
      digest: UNRELATED_DIGEST,
    };
    const unrelatedDev = {
      name: "inkling-2-mini-128k:dev",
      model: "inkling-2-mini-128k:dev",
      digest: PINNED_DIGEST,
    };
    const unrelatedRemote = {
      name: "ollama.com/other:cloud",
      model: "ollama.com/other:cloud",
      remote_host: "https://ollama.com:443",
      remote_model: "other:cloud",
    };
    const targetRow = {
      name: "inkling-2-mini-128k:latest",
      model: "inkling-2-mini-128k:latest",
      digest: `sha256:${PINNED_DIGEST.toUpperCase()}`,
    };

    const result = selectTarget([
      unrelatedLocal,
      targetRow,
      unrelatedDev,
      unrelatedRemote,
    ]);

    expect(result).toEqual({
      status: "matched",
      target: {
        row: targetRow,
        name: "inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
      },
      others: [unrelatedLocal, unrelatedDev, unrelatedRemote],
    });
  });

  it("accepts consistent bare and :latest aliases between name and model", () => {
    const latestWithBareModel = {
      name: "inkling-2-mini-128k:latest",
      model: "inkling-2-mini-128k",
      digest: PINNED_DIGEST,
    };
    const bareWithLatestModel = {
      name: "inkling-2-mini-128k",
      model: "inkling-2-mini-128k:latest",
      digest: PINNED_DIGEST,
    };

    expect(selectTarget([latestWithBareModel])).toEqual({
      status: "matched",
      target: {
        row: latestWithBareModel,
        name: "inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
      },
      others: [],
    });
    expect(selectTarget([bareWithLatestModel])).toEqual({
      status: "matched",
      target: {
        row: bareWithLatestModel,
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
      },
      others: [],
    });
  });

  it("distinguishes absent from malformed for empty or unrelated well-formed rows", () => {
    expect(selectTarget([])).toEqual({ status: "absent", others: [] });

    const unrelatedRows = [
      { name: "inkling-2-mini", digest: UNRELATED_DIGEST },
      { name: "inkling-2-mini-128k:dev", digest: PINNED_DIGEST },
      { name: "inkling-2-mini-128k:latest:latest", digest: PINNED_DIGEST },
      {
        name: "ollama.com/library/inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
      },
    ];
    expect(selectTarget(unrelatedRows)).toEqual({
      status: "absent",
      others: unrelatedRows,
    });
  });

  it("rejects non-object rows and missing or whitespace names as malformed", () => {
    expect(selectTarget([null])).toMatchObject({
      status: "malformed",
      code: "invalid-row",
    });
    expect(selectTarget(["inkling-2-mini-128k"])).toMatchObject({
      status: "malformed",
      code: "invalid-row",
    });
    expect(
      selectTarget([{ model: "inkling-2-mini-128k", digest: PINNED_DIGEST }]),
    ).toMatchObject({
      status: "malformed",
      code: "missing-name",
    });
    expect(selectTarget([{ name: "", digest: PINNED_DIGEST }])).toMatchObject({
      status: "malformed",
      code: "invalid-name",
    });
    expect(
      selectTarget([{ name: " inkling-2-mini-128k", digest: PINNED_DIGEST }]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-name",
    });
    expect(
      selectTarget([
        { name: "inkling-2-mini-128k:latest ", digest: PINNED_DIGEST },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-name",
    });
    expect(
      selectTarget([
        {
          name: "inkling-2-mini-128k",
          model: " inkling-2-mini-128k",
          digest: PINNED_DIGEST,
        },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-name",
    });
    expect(
      selectTarget([
        { name: "inkling-2-mini-128k", model: 123, digest: PINNED_DIGEST },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-name",
    });
  });

  it("inspects both name and model before filtering and rejects contradictory aliases", () => {
    const conflictingCases = [
      {
        name: "inkling-2-mini-128k",
        model: "other-model",
        digest: PINNED_DIGEST,
      },
      {
        name: "other-model",
        model: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
      },
      {
        name: "inkling-2-mini-128k:latest",
        model: "inkling-2-mini-128k:dev",
        digest: PINNED_DIGEST,
      },
      {
        name: "inkling-2-mini-128k:dev",
        model: "inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
      },
      {
        name: "inkling-2-mini-128k:latest",
        model: "ollama.com/library/inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
      },
      {
        name: "other-a:latest",
        model: "other-b:latest",
        digest: UNRELATED_DIGEST,
      },
    ];

    conflictingCases.forEach((row) => {
      expect(selectTarget([row])).toMatchObject({
        status: "malformed",
        code: "conflicting-alias",
      });
    });
  });

  it("rejects wrong bytes and truncated or missing digests on the candidate", () => {
    expect(
      selectTarget([
        { name: "inkling-2-mini-128k:latest", digest: WRONG_BYTES_DIGEST },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "digest-mismatch",
      observedDigest: WRONG_BYTES_DIGEST,
    });

    expect(
      selectTarget([
        {
          name: "inkling-2-mini-128k:latest",
          digest: PINNED_DIGEST.slice(0, 63),
        },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-digest",
    });

    expect(selectTarget([{ name: "inkling-2-mini-128k" }])).toMatchObject({
      status: "malformed",
      code: "invalid-digest",
    });

    expect(
      selectTarget([
        { name: "inkling-2-mini-128k", digest: ` ${PINNED_DIGEST}` },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-digest",
    });
  });

  it("rejects duplicate target candidates even when digests are equal", () => {
    expect(
      selectTarget([
        { name: "inkling-2-mini-128k", digest: PINNED_DIGEST },
        { name: "inkling-2-mini-128k:latest", digest: PINNED_DIGEST },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "duplicate-target",
    });

    expect(
      selectTarget([
        { name: "inkling-2-mini-128k:latest", digest: PINNED_DIGEST },
        { name: "inkling-2-mini-128k:latest", digest: PINNED_DIGEST },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "duplicate-target",
    });

    expect(
      selectTarget([
        { name: "inkling-2-mini-128k", digest: PINNED_DIGEST },
        { name: "inkling-2-mini-128k:latest", digest: WRONG_BYTES_DIGEST },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "duplicate-target",
    });
  });

  it("rejects remote indicators on a candidate", () => {
    const remoteCandidates = [
      {
        name: "inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
        remote_host: "https://ollama.com:443",
      },
      {
        name: "inkling-2-mini-128k:latest",
        digest: PINNED_DIGEST,
        remote_model: "inkling-2-mini-128k:cloud",
      },
      {
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
        remoteHost: "https://ollama.com:443",
      },
      {
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
        remoteModel: "inkling-2-mini-128k:cloud",
      },
      {
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
        remote: true,
      },
      {
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
        details: { remote_host: "https://ollama.com:443" },
      },
      {
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
        details: { remote_model: "inkling-2-mini-128k:cloud" },
      },
      {
        name: "inkling-2-mini-128k",
        digest: PINNED_DIGEST,
        details: { remote: true },
      },
    ];

    remoteCandidates.forEach((row) => {
      expect(selectTarget([row])).toMatchObject({
        status: "malformed",
        code: "remote-candidate",
      });
    });
  });

  it("rejects a malformed unrelated row alongside a valid target", () => {
    expect(
      selectTarget([
        { name: "inkling-2-mini-128k:latest", digest: PINNED_DIGEST },
        { name: "broken:latest", digest: "not-a-digest" },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-digest",
    });

    expect(
      selectTarget([
        { name: "inkling-2-mini-128k:latest", digest: PINNED_DIGEST },
        { name: "" },
      ]),
    ).toMatchObject({
      status: "malformed",
      code: "invalid-name",
    });
  });
});
