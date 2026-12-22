import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  makeDeclarationDigestFromChecks,
  parseChecks,
  type Check,
} from "./declarationsHelpers.ts";

/** Computes the expected SHA-256 digest of ordered `[id, command]` pairs. */
function _expectedDigest(checks: readonly Check[]): string {
  const pairs = checks.map((check) => {
    return [check.id, check.command] as const;
  });
  return createHash("sha256")
    .update(JSON.stringify(pairs), "utf8")
    .digest("hex");
}

describe("parseChecks declaration validation", () => {
  it("only absence opts out and explicit empty or non-string values are invalid", () => {
    const omitted = parseChecks(undefined);
    expect(omitted.kind).toBe("omitted");
    expect(Object.isFrozen(omitted)).toBe(true);

    const emptyArray = parseChecks("[]");
    expect(emptyArray.kind).toBe("invalid");
    if (emptyArray.kind === "invalid") {
      expect(emptyArray.fix).toContain(
        '--magpie-checks=\'[{"id":"unit","command":"pnpm test"}]\'',
      );
      expect(Object.isFrozen(emptyArray)).toBe(true);
    }

    const nonAbsenceInputs: unknown[] = [
      "",
      "   ",
      null,
      false,
      true,
      0,
      42,
      {},
      [],
      [{ id: "unit", command: "pnpm test" }],
    ];
    nonAbsenceInputs.forEach((value) => {
      expect(parseChecks(value).kind).toBe("invalid");
    });
  });

  it("rejects malformed JSON, extra keys, wrong types, and never echoes raw input", () => {
    const secretMarker = "SECRET-TOKEN-9941";
    const malformedCases = [
      `{"id":"${secretMarker}"`,
      `[{"id":"unit","command":"${secretMarker}","extra":true}]`,
      `[{"id":"unit","command":"pnpm test","__proto__":{"polluted":true}}]`,
      `[{"id":"unit"}]`,
      `[{"command":"pnpm test"}]`,
      `[{"id":123,"command":"pnpm test"}]`,
      `[{"id":"unit","command":123}]`,
      `"not-an-array"`,
      `{"id":"unit","command":"pnpm test"}`,
      `null`,
      `[{"id":"good","command":"pnpm test"},{"id":"bad","command":"true"}]`,
    ];

    malformedCases.forEach((raw) => {
      const result = parseChecks(raw);
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") {
        expect(result.reason).not.toContain(secretMarker);
        expect(result.fix).not.toContain(secretMarker);
        expect(result.fix).toContain(
          '--magpie-checks=\'[{"id":"unit","command":"pnpm test"}]\'',
        );
      }
    });
  });

  it("enforces 1 to 8 entries and rejects duplicate IDs or duplicate commands", () => {
    const eightChecks = Array.from({ length: 8 }, (_unused, index) => {
      return {
        id: `check_${index + 1}`,
        command: `pnpm test --run-id=${index + 1}`,
      };
    });
    const eightResult = parseChecks(JSON.stringify(eightChecks));
    expect(eightResult.kind).toBe("declared");
    if (eightResult.kind === "declared") {
      expect(eightResult.checks).toHaveLength(8);
    }

    const nineChecks = [
      ...eightChecks,
      { id: "check_9", command: "pnpm test --run-id=9" },
    ];
    expect(parseChecks(JSON.stringify(nineChecks)).kind).toBe("invalid");

    const duplicateId = JSON.stringify([
      { id: "same", command: "pnpm test" },
      { id: "same", command: "pnpm type-check" },
    ]);
    expect(parseChecks(duplicateId).kind).toBe("invalid");

    const duplicateCommand = JSON.stringify([
      { id: "first", command: "pnpm test" },
      { id: "second", command: "pnpm test" },
    ]);
    expect(parseChecks(duplicateCommand).kind).toBe("invalid");
  });

  it("enforces exact ID character class and 48 vs 49 character length", () => {
    const maxId = `${"aA0_-".repeat(9)}xyz`;
    expect(maxId).toHaveLength(48);
    const validMax = parseChecks(
      JSON.stringify([{ id: maxId, command: "pnpm test" }]),
    );
    expect(validMax.kind).toBe("declared");

    const tooLongId = `${maxId}1`;
    expect(tooLongId).toHaveLength(49);
    expect(
      parseChecks(JSON.stringify([{ id: tooLongId, command: "pnpm test" }]))
        .kind,
    ).toBe("invalid");

    const invalidIds = [
      "",
      "   ",
      " unit",
      "unit ",
      "unit.test",
      "unit:1",
      "unit/1",
      "unit@1",
      "unit$1",
      "unit\n1",
      "ünit",
    ];
    invalidIds.forEach((id) => {
      expect(
        parseChecks(JSON.stringify([{ id, command: "pnpm test" }])).kind,
      ).toBe("invalid");
    });
  });

  it("rejects blank commands, controls, line separators, and ill-formed Unicode", () => {
    const invalidCommands = [
      "",
      "   ",
      "\u00A0",
      "pnpm test\npnpm lint",
      "pnpm test\rpnpm lint",
      "pnpm\ttest",
      "pnpm test\0",
      "pnpm test \x1b[31mred",
      "pnpm test \x07",
      "pnpm test \x7f",
      "pnpm test \u0085next",
      "pnpm test \u009bcsi",
      "pnpm test \u2028line",
      "pnpm test \u2029para",
    ];
    invalidCommands.forEach((command) => {
      expect(parseChecks(JSON.stringify([{ id: "unit", command }])).kind).toBe(
        "invalid",
      );
    });

    expect(
      parseChecks('[{"id":"unit","command":"pnpm test \\uD800"}]').kind,
    ).toBe("invalid");
    expect(
      parseChecks('[{"id":"unit","command":"pnpm test \\uDC00"}]').kind,
    ).toBe("invalid");
    expect(
      parseChecks('[{"id":"unit","command":"pnpm test \uD800"}]').kind,
    ).toBe("invalid");
  });

  it("enforces exact 2,048 vs 2,049 UTF-8 byte command limits with multibyte characters", () => {
    const prefix = "pnpm test # ";
    expect(Buffer.byteLength(prefix, "utf8")).toBe(12);
    const emojiPad = "🧪".repeat(509);
    expect(Buffer.byteLength(emojiPad, "utf8")).toBe(2036);
    const exactEmojiCommand = `${prefix}${emojiPad}`;
    expect(Buffer.byteLength(exactEmojiCommand, "utf8")).toBe(2048);

    const exactResult = parseChecks(
      JSON.stringify([{ id: "emoji", command: exactEmojiCommand }]),
    );
    expect(exactResult.kind).toBe("declared");

    const overEmojiCommand = `${exactEmojiCommand}a`;
    expect(Buffer.byteLength(overEmojiCommand, "utf8")).toBe(2049);
    expect(
      parseChecks(JSON.stringify([{ id: "emoji", command: overEmojiCommand }]))
        .kind,
    ).toBe("invalid");

    const threeByteExact = `test ${"✓".repeat(681)}`;
    expect(Buffer.byteLength(threeByteExact, "utf8")).toBe(2048);
    expect(
      parseChecks(JSON.stringify([{ id: "utf8", command: threeByteExact }]))
        .kind,
    ).toBe("declared");

    const threeByteOver = `${threeByteExact}x`;
    expect(Buffer.byteLength(threeByteOver, "utf8")).toBe(2049);
    expect(
      parseChecks(JSON.stringify([{ id: "utf8", command: threeByteOver }]))
        .kind,
    ).toBe("invalid");
  });

  it("rejects obvious placeholders while preserving compound assertions and real checks", () => {
    const placeholders = [
      "true",
      "  true  ",
      "true ignored",
      "true;",
      "/bin/true",
      "/usr/bin/true",
      "'true'",
      "(true)",
      "{ true; }",
      "command true",
      "builtin true",
      "FOO=1 true",
      "CHECK_MODE=$MODE true",
      'A=1 B="${MODE}" true',
      "CHECK_MODE=$MODE :",
      "CHECK_MODE=$MODE echo ok",
      "CHECK_MODE=$MODE printf '%s\\n' ok",
      "CHECK_MODE=$MODE exit 0",
      "CHECK_MODE=$MODE command true",
      "CHECK_MODE=$MODE command --",
      ":",
      "  :  ",
      ": ignored arg",
      ":;",
      "builtin :",
      "exit 0",
      "  exit   0  ",
      "exit 0;",
      "exit '0'",
      "exit 00",
      "exit -0",
      "exit -- 0",
      "exit",
      "(exit 0)",
      "{ exit 0; }",
      "echo",
      "echo ok",
      "  echo   done  ",
      "echo -n PASS",
      "echo 'ok && still echo'",
      'echo "a | b"',
      "/bin/echo ok",
      "echo ok # comment",
      "echo ok >/dev/null",
      "printf",
      "printf 'ok\\n'",
      "printf '%s\\n' pass",
      "/usr/bin/printf ok",
      "# comment only",
      "CHECK_MODE=unit",
      "  CHECK_MODE=unit  ",
      "A=1 B='two' C=\"three\"",
      "CHECK_MODE=",
      "(CHECK_MODE=unit)",
      "{ CHECK_MODE=unit; }",
      "CHECK_MODE=unit;",
      "CHECK_MODE=unit # comment",
      "CHECK_MODE=unit >/dev/null",
      "command --",
    ];

    placeholders.forEach((command) => {
      expect(
        parseChecks(JSON.stringify([{ id: "placeholder", command }])).kind,
        `expected placeholder rejected: ${command}`,
      ).toBe("invalid");
    });

    const validCommands = [
      "pnpm test",
      "NODE_ENV=test pnpm test",
      "CHECK_MODE=$MODE pnpm test",
      "CI=1 NODE_ENV=test grep -qx AFTER status.txt",
      "OUT=$(pnpm test)",
      "OUT=`pnpm test`",
      'OUT="$(pnpm test)"',
      "A=1 OUT=$(pnpm test)",
      "OUT=${REQUIRED:?missing}",
      "${REQUIRED:?missing}",
      "CHECK_MODE=unit && pnpm test",
      "'CHECK_MODE=unit'",
      "grep -qx AFTER status.txt",
      "test -s status.txt",
      "exit 1",
      "exit 7",
      "echo checking && pnpm test",
      "pnpm test && echo ok",
      "printf 'checking\\n'; pnpm test",
      "printf '%s\\n' ok | grep -qx ok",
      "echo ok | grep -q ok",
      "true && pnpm test",
      "command -v node",
      "echo_check",
      "true-test",
      "printf_runner",
      ":check",
    ];

    validCommands.forEach((command) => {
      expect(
        parseChecks(JSON.stringify([{ id: "real", command }])).kind,
        `expected command accepted: ${command}`,
      ).toBe("declared");
    });
  });

  it("preserves exact order and spaces, changes digest on reorder, and freezes the selection", () => {
    const first: Check = { id: "unit", command: "  pnpm   test  " };
    const second: Check = { id: "types", command: "pnpm type-check" };

    const forward = parseChecks(JSON.stringify([first, second]));
    const reversed = parseChecks(JSON.stringify([second, first]));

    expect(forward.kind).toBe("declared");
    expect(reversed.kind).toBe("declared");
    if (forward.kind !== "declared" || reversed.kind !== "declared") {
      throw new Error("Expected declared selections.");
    }

    expect(forward.checks).toEqual([first, second]);
    expect(forward.checks[0]?.command).toBe("  pnpm   test  ");
    expect(forward.declarationDigest).toBe(_expectedDigest([first, second]));
    expect(forward.declarationDigest).toBe(
      makeDeclarationDigestFromChecks([first, second]),
    );
    expect(forward.declarationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(reversed.declarationDigest).not.toBe(forward.declarationDigest);

    expect(Object.isFrozen(forward)).toBe(true);
    expect(Object.isFrozen(forward.checks)).toBe(true);
    expect(Object.isFrozen(forward.checks[0])).toBe(true);
    expect(Object.isFrozen(forward.checks[1])).toBe(true);
  });
});
