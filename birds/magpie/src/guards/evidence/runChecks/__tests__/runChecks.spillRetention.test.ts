import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { makeBashResultFromOptions } from "../../../shell/__tests__/createShellTestHelpers.ts";
import { createShell } from "../../../shell/createShell.ts";
import { retainSpill } from "../../../shell/retainSpill/retainSpill.ts";
import { makeCheckTailFromText } from "../../checkOutputHelpers.ts";
import { MAX_CHECK_TAIL_BYTES } from "../../recordsHelpers/recordsHelpers.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  makeBashToolResult,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks spill retention and output redaction", () => {
  it("retains full bytes on successful truncation without disturbing model run.shell.lastFailure", async () => {
    const harness = await createCheckRunHarness({
      checks: [
        { id: "big-pass", command: "pnpm test" },
        { id: "big-fail", command: "pnpm lint" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });

    // Separate model shell tracker already recorded exit 42.
    const modelShell = createShell();
    await modelShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "model-call-1",
        text: "model failed\n\nCommand exited with code 42",
        isError: true,
        structuredContent: {
          output: "model failed",
          truncated: false,
          exit_code: 42,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: harness.workspace,
      directory: harness.checkpoint.directory,
    });
    expect(modelShell.lastFailure()).toEqual({ kind: "exit", exitCode: 42 });

    const passSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-1234567890abcdef.log",
    );
    const failSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-fedcba0987654321.log",
    );
    const passFullContent = `pass-header\n${"p".repeat(60_000)}\npass-tail\n`;
    const failFullContent = `fail-header\n${"f".repeat(60_000)}\nfail-tail\n`;
    await writeFile(passSpill, passFullContent, "utf8");
    await writeFile(failSpill, failFullContent, "utf8");

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      createBashTool: () => {
        return {
          execute: async (_id: string, params: { command: string }) => {
            if (params.command === "pnpm test") {
              return {
                content: [
                  {
                    type: "text",
                    text: `pass-tail\n\n[Showing lines 1-2000 of 3000 (50.0KB limit). Full output: ${passSpill}]`,
                  },
                ],
                details: {
                  truncation: { truncated: true },
                  fullOutputPath: passSpill,
                },
                structuredContent: {
                  output: passFullContent,
                  truncated: false,
                  exit_code: 0,
                  wall_time_seconds: 0.3,
                },
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: `fail-tail\n\n[Showing lines 1-2000 of 3000. Full output: ${failSpill}]\n\nCommand exited with code 3`,
                },
              ],
              details: {
                truncation: { truncated: true },
                fullOutputPath: failSpill,
              },
              structuredContent: {
                output: "bounded",
                truncated: true,
                full_output_path: failSpill,
                exit_code: 3,
                wall_time_seconds: 0.4,
              },
              isError: true,
            };
          },
        };
      },
    });

    expect(pass.complete).toBe(true);
    if (!pass.complete) {
      throw new Error(
        "Expected truncated checks with retained spills to pass.",
      );
    }
    expect(pass.results[0]?.exitCode).toBe(0);
    expect(pass.results[0]?.truncated).toBe(true);
    expect(pass.results[0]?.tail).toBe("pass-tail");
    expect(pass.results[0]?.spill.status).toBe("retained");
    if (pass.results[0]?.spill.status === "retained") {
      expect(
        await readFile(
          join(harness.checkpoint.directory, pass.results[0].spill.path),
          "utf8",
        ),
      ).toBe(passFullContent);
    }

    expect(pass.results[1]?.exitCode).toBe(3);
    expect(pass.results[1]?.truncated).toBe(true);
    expect(pass.results[1]?.tail).toBe("fail-tail");
    expect(pass.results[1]?.spill.status).toBe("retained");
    if (pass.results[1]?.spill.status === "retained") {
      expect(
        await readFile(
          join(harness.checkpoint.directory, pass.results[1].spill.path),
          "utf8",
        ),
      ).toBe(failFullContent);
    }

    // Model shell tracker was never modified by check execution.
    expect(modelShell.lastFailure()).toEqual({ kind: "exit", exitCode: 42 });
    await harness.ledger.close();
  });

  it("redacts raw declarations and spill paths before clipping, marks silence and truncation, and preserves 4 KiB UTF-8 unit boundaries", async () => {
    // Direct makeCheckTailFromText unit checks.
    expect(makeCheckTailFromText("")).toEqual({ tail: "", truncated: false });

    const exactEmoji = "🧪".repeat(1024);
    expect(Buffer.byteLength(exactEmoji, "utf8")).toBe(MAX_CHECK_TAIL_BYTES);
    expect(makeCheckTailFromText(exactEmoji)).toEqual({
      tail: exactEmoji,
      truncated: false,
    });

    const overEmoji = `a${exactEmoji}`;
    const clippedEmoji = makeCheckTailFromText(overEmoji);
    expect(clippedEmoji).toEqual({ tail: exactEmoji, truncated: true });
    expect(Buffer.byteLength(clippedEmoji.tail, "utf8")).toBeLessThanOrEqual(
      MAX_CHECK_TAIL_BYTES,
    );
    expect(clippedEmoji.tail).not.toContain("\uFFFD");

    // Never splits an escaped control sequence across the 4 KiB boundary.
    const boundaryEscape = `\n${"x".repeat(MAX_CHECK_TAIL_BYTES - 1)}`;
    const clippedEscape = makeCheckTailFromText(boundaryEscape);
    expect(clippedEscape).toEqual({
      tail: "x".repeat(MAX_CHECK_TAIL_BYTES - 1),
      truncated: true,
    });

    // Escapes ANSI, bidi, zero-width, controls, and unpaired surrogates.
    const unsafeChars = "a\x1b[31m\u202e\u200b\u2028\uD800b\n";
    const escaped = makeCheckTailFromText(unsafeChars);
    expect(escaped.truncated).toBe(false);
    expect(escaped.tail).toBe("a\\x1b[31m\\u202e\\u200b\\u2028\\ud800b\\n");

    // End-to-end redaction before clipping + silence vs literal "(no output)".
    const secretCommand = "grep -qx SECRET_SENTINEL_CMD status.txt";
    const harness = await createCheckRunHarness({
      checks: [
        { id: "silent", command: "test -s status.txt" },
        { id: "literal-no-out", command: "grep -qx BEFORE status.txt" },
        { id: "leaky", command: secretCommand },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: harness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const fakeQuotedSpill = join(
      harness.workspace.tmpDir,
      "pi-bash-0123456789abcdef.log",
    );
    await writeFile(fakeQuotedSpill, "must never be opened\n", "utf8");
    const retainSpy = vi.fn(retainSpill);

    const pass = await runChecks({
      run: harness.run,
      ledger: harness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: retainSpy,
      createBashTool: () => {
        return {
          execute: async (_id: string, params: { command: string }) => {
            if (params.command === "test -s status.txt") {
              return makeBashToolResult({ exitCode: 0, output: "" });
            }
            if (params.command === "grep -qx BEFORE status.txt") {
              return makeBashToolResult({
                exitCode: 0,
                text: "(no output)",
                output: "(no output)",
              });
            }
            // Raw command and quoted spill path sit near the 4 KiB clip edge.
            const rawText = `${"z".repeat(4500)} ${secretCommand} ${fakeQuotedSpill} tail-end`;
            return makeBashToolResult({
              exitCode: 1,
              text: rawText,
              output: rawText,
            });
          },
        };
      },
    });

    expect(pass.complete).toBe(true);
    if (!pass.complete) {
      throw new Error("Expected sanitization pass to complete.");
    }
    expect(retainSpy).not.toHaveBeenCalled();
    expect(pass.results[0]?.tail).toBe("");
    expect(pass.results[0]?.truncated).toBe(false);
    expect(pass.results[1]?.tail).toBe("(no output)");
    expect(pass.results[1]?.truncated).toBe(false);
    expect(pass.results[2]?.truncated).toBe(true);
    expect(pass.results[2]?.tail).toContain("tail-end");
    expect(pass.results[2]?.tail).not.toContain("SECRET_SENTINEL_CMD");
    expect(pass.results[2]?.tail).not.toContain("pi-bash-0123456789abcdef");
    expect(
      Buffer.byteLength(pass.results[2]?.tail ?? "", "utf8"),
    ).toBeLessThanOrEqual(MAX_CHECK_TAIL_BYTES);
    await harness.ledger.close();
  });
});
