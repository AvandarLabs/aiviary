import { describe, expect, it } from "vitest";
import {
  buildBuildChildArgvSuffix,
  parseBuildLaunchFromArgv,
} from "./buildChildArgvHelpers.ts";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
} from "../__tests__/buildChildTestHelpers.ts";

const _TOKEN = `${BUILD_TEST_ID}.${BUILD_TEST_NONCE}`;
const _SUFFIX = buildBuildChildArgvSuffix({
  buildId: BUILD_TEST_ID,
  nonce: BUILD_TEST_NONCE,
});

describe("buildChildArgvHelpers", () => {
  it("round-trips the fixed launch, after isolated launcher flags", () => {
    expect(_SUFFIX).toEqual([
      "--mode",
      "rpc",
      "--no-session",
      "--magpie-build-rpc",
      _TOKEN,
    ]);
    expect(
      parseBuildLaunchFromArgv([
        "--extension",
        "/tmp/read.ts",
        "--offline",
        ..._SUFFIX,
      ]),
    ).toEqual({
      kind: "build",
      buildId: BUILD_TEST_ID,
      nonce: BUILD_TEST_NONCE,
      token: _TOKEN,
    });
  });

  it.each([
    { buildId: BUILD_TEST_ID.toUpperCase(), nonce: BUILD_TEST_NONCE },
    { buildId: BUILD_TEST_ID, nonce: BUILD_TEST_NONCE.slice(1) },
  ])("does not build a launch for $buildId and $nonce", (identity) => {
    expect(() => {
      return buildBuildChildArgvSuffix(identity);
    }).toThrow("32 lowercase hex characters");
  });

  it.each([
    { name: "no arguments", argv: [] },
    { name: "an ordinary RPC session", argv: ["--mode", "rpc"] },
    { name: "text after --", argv: ["--mode", "rpc", "--", ..._SUFFIX] },
  ])("treats $name as ordinary", ({ argv }) => {
    expect(parseBuildLaunchFromArgv(argv)).toEqual({ kind: "ordinary" });
  });

  it.each([
    { name: "a prompt first", argv: ["hello", ..._SUFFIX], reason: /isolated/ },
    { name: "a prompt last", argv: [..._SUFFIX, "hello"], reason: /suffix/ },
    {
      name: "a flag that takes --mode as its value",
      argv: ["--model", ..._SUFFIX],
      reason: /suffix/,
    },
    {
      name: "an equals sign",
      argv: [..._SUFFIX.slice(0, 3), `--magpie-build-rpc=${_TOKEN}`],
      reason: /suffix/,
    },
    {
      name: "print mode",
      argv: ["--mode", "json", ..._SUFFIX.slice(2)],
      reason: /suffix/,
    },
    { name: "two launches", argv: [..._SUFFIX, ..._SUFFIX], reason: /Dupl/ },
    { name: "a delimiter", argv: [..._SUFFIX, "--"], reason: /delimiter/ },
    {
      name: "checks",
      argv: ["--magpie-checks", "[]", ..._SUFFIX],
      reason: /--magpie-checks/,
    },
    {
      name: "a long nonce",
      argv: [..._SUFFIX.slice(0, -1), `${_TOKEN}0`],
      reason: /Malformed/,
    },
    {
      name: "a third part",
      argv: [..._SUFFIX.slice(0, -1), `${_TOKEN}.${BUILD_TEST_NONCE}`],
      reason: /Malformed/,
    },
  ])("refuses $name", ({ argv, reason }) => {
    expect(parseBuildLaunchFromArgv(argv)).toEqual({
      kind: "invalid",
      reason: expect.stringMatching(reason),
    });
  });
});
