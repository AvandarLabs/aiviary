import { describe, expect, it } from "vitest";
import { isBuildInvocation } from "../../invocationHelpers.ts";
import type { DeliveryRequest } from "../args.types.ts";
import { buildDeliveryHelp, parseDeliveryArgs } from "../argsHelpers.ts";

const _ID = "0123456789abcdef".repeat(2);
const _DIGEST = "a".repeat(64);

describe("isBuildInvocation", () => {
  it("reserves only a leading build flag", () => {
    expect(isBuildInvocation(["--magpie-build", _ID])).toBe(true);
    expect(isBuildInvocation([`--magpie-build=${_ID}`])).toBe(true);
    expect(isBuildInvocation([])).toBe(false);
    expect(isBuildInvocation(["--print", "--magpie-build"])).toBe(false);
    expect(isBuildInvocation(["--magpie-build-rpc", _ID])).toBe(false);
  });
});

describe("parseDeliveryArgs", () => {
  it.each<[readonly string[], DeliveryRequest]>([
    [["--help"], { kind: "help" }],
    [["-h"], { kind: "help" }],
    [["--version"], { kind: "version" }],
    [[_ID], { kind: "new", planId: _ID, isNonInteractive: false }],
    [
      [_ID, "--base", "main", "--remote=origin", "--non-interactive"],
      {
        kind: "new",
        planId: _ID,
        base: "main",
        remote: "origin",
        isNonInteractive: true,
      },
    ],
    [
      ["--resume", _ID],
      {
        kind: "resume",
        buildId: _ID,
        isAcceptingChanges: false,
        isNonInteractive: false,
      },
    ],
    [
      ["--resume", _ID, "--accept-changes", "--base", "release/1.x"],
      {
        kind: "resume",
        buildId: _ID,
        base: "release/1.x",
        isAcceptingChanges: true,
        isNonInteractive: false,
      },
    ],
    [["--resume", _ID, "--status"], { kind: "status", buildId: _ID }],
    [
      ["--resume", _ID, "--close", "--non-interactive"],
      { kind: "close", buildId: _ID },
    ],
    [
      ["--resume", _ID, "--open-pr", _DIGEST],
      {
        kind: "open-pr",
        buildId: _ID,
        handoffSha256: _DIGEST,
        isNonInteractive: false,
      },
    ],
    [
      ["--resume", _ID, "--open-pr", _DIGEST, "--non-interactive"],
      {
        kind: "open-pr",
        buildId: _ID,
        handoffSha256: _DIGEST,
        isNonInteractive: true,
      },
    ],
  ])("reads %j as %j", (argv, request) => {
    expect(parseDeliveryArgs(argv)).toEqual(request);
  });

  it.each<[readonly string[], RegExp]>([
    [[], /plan ID/],
    [[""], /32 lowercase/],
    [["not-an-id"], /32 lowercase/],
    [[_ID.toUpperCase()], /32 lowercase/],
    [[_ID, _ID], /one plan ID/],
    [["--", _ID], /--/],
    [[`--magpie-build=${_ID}`], /inline value/],
    [["--magpie-build", _ID], /--magpie-build/],
    [[_ID, "--model", "ollama/other"], /--model/],
    [[_ID, "--base", "main", "--base", "main"], /Duplicate option --base/],
    [[_ID, "--base", ""], /--base/],
    [[_ID, "--base", "two words"], /--base/],
    [[_ID, "--remote=-x"], /--remote/],
    [[_ID, "--remote=https://me:secret@github.com/a/b"], /--remote needs/],
    [[_ID, "--help"], /--help must be used alone/],
    [["--version", "--status"], /--version must be used alone/],
    [["--resume"], /resume/],
    [["--resume", "nope"], /32 lowercase/],
    [["--resume", _ID, _ID], /plan ID/],
    [["--status"], /--status requires --resume/],
    [[_ID, "--accept-changes"], /--accept-changes requires --resume/],
    [["--resume", _ID, "--status", "--close"], /at most one/],
    [["--resume", _ID, "--accept-changes", "--status"], /at most one/],
    [["--resume", _ID, "--open-pr", "abc"], /64 lowercase/],
    [["--resume", _ID, "--open-pr", _DIGEST, "--base", "x"], /--base/],
    [["--resume", _ID, "--status", "--remote", "x"], /--remote/],
    [["--resume", _ID, "--close", "--base", "x"], /--base/],
  ])("refuses %j", (argv, problem) => {
    expect(() => {
      return parseDeliveryArgs(argv);
    }).toThrow(problem);
  });

  it("lists every option in one help text", () => {
    const help = buildDeliveryHelp();
    [
      "--resume",
      "--accept-changes",
      "--status",
      "--open-pr",
      "--close",
      "--base",
      "--remote",
      "--non-interactive",
      "--help",
      "--version",
    ].forEach((flag) => {
      expect(help).toContain(flag);
    });
  });
});
