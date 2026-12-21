import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShell, SPILL_LOSS_MESSAGE } from "../createShell.ts";
import { retainSpill } from "../retainSpill/retainSpill.ts";
import {
  cleanupShellTempFixtures,
  createShellTempFixture,
} from "../retainSpill/__tests__/retainSpillTestHelpers.ts";
import {
  makeBashResultFromOptions,
  makeBashUpdateFromOptions,
  readResultText,
} from "./createShellTestHelpers.ts";

afterEach(cleanupShellTempFixtures);

describe("createShell spill loss sanitization and conflicts", () => {
  it("omits invalid references and labels loss without raw errors on original and retention failures", async () => {
    const fixture = await createShellTempFixture();
    const invalidSource = join(fixture.root, "outside-pi-bash.log");
    const rawSystemError =
      "ENOSPC: no space left on device, write '/private/secret/tmp/pi-bash-0123456789abcdef.log'";

    const shell = createShell();

    const originalFailResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "orig-fail",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Could not save the full output: ${rawSystemError}]\n\nCommand exited with code 3`,
        isError: true,
        details: { fullOutputError: rawSystemError },
        structuredContent: {
          output: "[... 100 bytes omitted ...]\n\ntail",
          truncated: true,
          full_output_error: rawSystemError,
          exit_code: 3,
          wall_time_seconds: 0.5,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const originalFailText = readResultText(originalFailResult);
    expect(originalFailText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand exited with code 3`,
    );
    expect(originalFailText).not.toContain("ENOSPC");
    expect(originalFailText).not.toContain("/private/secret");
    expect(originalFailResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(originalFailResult?.structuredContent).toEqual({
      output: "[... 100 bytes omitted ...]\n\ntail",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 3,
      wall_time_seconds: 0.5,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 3 });

    const retentionFailResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "retain-fail",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${invalidSource}]\n\nCommand exited with code 4`,
        isError: true,
        details: { fullOutputPath: invalidSource },
        structuredContent: {
          output: "bounded 1 MiB body",
          truncated: true,
          full_output_path: invalidSource,
          exit_code: 4,
          wall_time_seconds: 0.8,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retentionFailText = readResultText(retentionFailResult);
    expect(retentionFailText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand exited with code 4`,
    );
    expect(retentionFailText).not.toContain(invalidSource);
    expect(retentionFailResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        retentionFailResult?.details,
        "fullOutputPath",
      ),
    ).toBe(false);
    expect(retentionFailResult?.structuredContent).toEqual({
      output: "bounded 1 MiB body",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 4,
      wall_time_seconds: 0.8,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 4 });

    const flushFailSpill = join(
      fixture.tempDirectory,
      "pi-bash-deadbeef01234567.log",
    );
    shell.update(
      makeBashUpdateFromOptions({
        toolCallId: "timeout-flush-fail",
        fullOutputPath: flushFailSpill,
      }),
    );
    const flushFailResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "timeout-flush-fail",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Could not save the full output: ${rawSystemError}]\n\nCommand timed out after 7 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const flushFailText = readResultText(flushFailResult);
    expect(flushFailText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand timed out after 7 seconds`,
    );
    expect(flushFailText).not.toContain("ENOSPC");
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 7,
    });
  });

  it("fails closed when structuredContent.full_output_path contradicts details.fullOutputPath", async () => {
    const fixture = await createShellTempFixture();
    const validSpill = join(
      fixture.tempDirectory,
      "pi-bash-0011223344556677.log",
    );
    const conflictingSpill = join(
      fixture.tempDirectory,
      "pi-bash-8899aabbccddeeff.log",
    );
    await writeFile(validSpill, "valid\n");
    await writeFile(conflictingSpill, "conflicting\n");

    const retainSpy = vi.fn(retainSpill);
    const shell = createShell(retainSpy);
    const result = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "conflict-paths",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${validSpill}]`,
        details: { fullOutputPath: validSpill },
        structuredContent: {
          output: "bounded",
          truncated: true,
          full_output_path: conflictingSpill,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(retainSpy).not.toHaveBeenCalled();
    expect(readResultText(result)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]`,
    );
    expect(result?.details).toEqual({ fullOutputError: SPILL_LOSS_MESSAGE });
    expect(result?.structuredContent).toEqual({
      output: "bounded",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });
  });

  it("fails closed when structuredContent has non-string path or contradictory error", async () => {
    const fixture = await createShellTempFixture();
    const validSpill = join(
      fixture.tempDirectory,
      "pi-bash-7766554433221100.log",
    );
    await writeFile(validSpill, "valid\n");

    const retainSpy = vi.fn(retainSpill);
    const shell = createShell(retainSpy);

    const nonStringPathResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "conflict-non-string-path",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${validSpill}]`,
        details: { fullOutputPath: validSpill },
        structuredContent: {
          output: "bounded",
          truncated: true,
          full_output_path: 123,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(retainSpy).not.toHaveBeenCalled();
    expect(readResultText(nonStringPathResult)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]`,
    );
    expect(nonStringPathResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(nonStringPathResult?.structuredContent).toEqual({
      output: "bounded",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });

    const rawStructuredError = "ENOSPC: /private/tmp/internal";
    const contradictoryErrorResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "conflict-structured-error",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${validSpill}]`,
        details: { fullOutputPath: validSpill },
        structuredContent: {
          output: "bounded",
          truncated: true,
          full_output_error: rawStructuredError,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(retainSpy).not.toHaveBeenCalled();
    expect(readResultText(contradictoryErrorResult)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]`,
    );
    expect(contradictoryErrorResult?.details).toEqual({
      fullOutputError: SPILL_LOSS_MESSAGE,
    });
    expect(contradictoryErrorResult?.structuredContent).toEqual({
      output: "bounded",
      truncated: true,
      full_output_error: SPILL_LOSS_MESSAGE,
      exit_code: 0,
      wall_time_seconds: 0.1,
    });
  });
});
