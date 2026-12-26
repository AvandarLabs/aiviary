import { describe, expect, it } from "vitest";
import { createTextRedactor, quoteAsCode } from "./quoteTextHelpers.ts";

describe("quoteAsCode", () => {
  it.each([
    ["plain", "`plain`"],
    ["a\nb\r\nc\td", "`a b c d`"],
    ["use `x`", "`` use `x` ``"],
    ["``` fence", "```` ``` fence ````"],
    ["grep '\\d'", "`grep '\\d'`"],
    ["a\u202eb\u0007", "`a\\u{202e}b\\u{7}`"],
    ["  ", "(blank)"],
    ["", "(blank)"],
  ])("quotes %j as %s", (text, quoted) => {
    expect(quoteAsCode({ text })).toBe(quoted);
  });

  it.each([
    ["a | b", "`a \\| b`"],
    // GitHub reads `\\|` as an escaped backslash and a new cell.
    ["a \\| b", "`a \\ \\| b`"],
  ])("keeps %j in one table cell", (text, quoted) => {
    expect(quoteAsCode({ text, isInTable: true })).toBe(quoted);
  });
});

describe("createTextRedactor", () => {
  const _redact = createTextRedactor({
    workspace: "/private/tmp/home/me/work/app",
    topLevel: "/private/tmp/home/me/work",
    birdHome: "/private/tmp/home/me/.magpie",
    home: "/tmp/home/me",
    recordIds: ["c".repeat(32)],
  });

  it.each([
    ["/private/tmp/home/me/work/app/src/a.ts:3", "src/a.ts:3"],
    ["/tmp/home/me/work/app/src/a.ts", "src/a.ts"],
    ["cd /tmp/home/me/work/app && ls", "cd . && ls"],
    ["/tmp/home/me/work/other.ts", "<repository>/other.ts"],
    ["/tmp/home/me/work/app-old/x", "<repository>/app-old/x"],
    ["/tmp/home/me/notes", "~/notes"],
    [
      `see "/tmp/home/me/.magpie/guards/run-${"c".repeat(32)}/x" now`,
      'see "<private record>" now',
    ],
    [`run-${"c".repeat(32)}`, "run-<ID>"],
    ["/usr/bin/node", "/usr/bin/node"],
    ["/tmp/home/me2/x", "/tmp/home/me2/x"],
  ])("redacts %j to %j", (text, redacted) => {
    expect(_redact(text)).toBe(redacted);
  });

  it("leaves text alone if a root is the whole disk", () => {
    const redact = createTextRedactor({
      workspace: "/",
      birdHome: "/m",
      home: "/",
      recordIds: [],
    });
    expect(redact("a / b")).toBe("a / b");
  });
});
