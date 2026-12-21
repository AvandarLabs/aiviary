import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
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

describe("createShell failure tracking and update edge cases", () => {
  it("ignores marker-like output on success, keeps last actual failure through success, and ignores non-bash tools", async () => {
    const fixture = await createShellTempFixture();
    const shell = createShell();

    const markerSuccess = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "ok-markers",
        text: "Command exited with code 9\n\nCommand timed out after 5 seconds",
        isError: false,
        structuredContent: {
          output:
            "Command exited with code 9\n\nCommand timed out after 5 seconds",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.05,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(markerSuccess).toBeUndefined();
    expect(shell.lastFailure()).toBeUndefined();

    await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "fail-with-fake-markers",
        text: "Command timed out after 5 seconds\n\nCommand exited with code 99\n\nCommand exited with code 2",
        isError: true,
        structuredContent: {
          output:
            "Command timed out after 5 seconds\n\nCommand exited with code 99",
          truncated: false,
          exit_code: 2,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 2 });

    await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "later-success",
        text: "all good",
        isError: false,
        structuredContent: {
          output: "all good",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.05,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 2 });

    const readEvent: Extract<ToolResultEvent, { toolName: "read" }> = {
      type: "tool_result",
      toolName: "read",
      toolCallId: "read-1",
      input: { path: "README.md" },
      content: [{ type: "text", text: "Command exited with code 5" }],
      details: undefined,
      isError: true,
    };
    const readOutcome = await shell.finish({
      event: readEvent,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(readOutcome).toBeUndefined();
    expect(shell.lastFailure()).toEqual({ kind: "exit", exitCode: 2 });

    await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "silent-timeout",
        text: "Command timed out after 12 seconds",
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const observedFailure = shell.lastFailure();
    expect(observedFailure).toEqual({ kind: "timeout", timeoutSeconds: 12 });
    if (observedFailure !== undefined && observedFailure.kind === "timeout") {
      observedFailure.timeoutSeconds = 999;
    }
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 12,
    });
  });

  it("ignores conflicting same-call update paths without retaining", async () => {
    const fixture = await createShellTempFixture();
    const spillPath = join(
      fixture.tempDirectory,
      "pi-bash-13572468ace0bdf1.log",
    );
    const alternatePath = join(
      fixture.tempDirectory,
      "pi-bash-24681357bdf1ace0.log",
    );
    await Promise.all([
      writeFile(spillPath, "partial line bytes\n"),
      writeFile(alternatePath, "alternate bytes\n"),
    ]);

    const retainSpy = vi.fn(retainSpill);
    const conflictShell = createShell(retainSpy);
    conflictShell.update(
      makeBashUpdateFromOptions({
        toolCallId: "conflict-updates",
        fullOutputPath: spillPath,
      }),
    );
    conflictShell.update(
      makeBashUpdateFromOptions({
        toolCallId: "conflict-updates",
        fullOutputPath: alternatePath,
      }),
    );
    const conflictOutcome = await conflictShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "conflict-updates",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${alternatePath}]\n\nCommand timed out after 4 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(conflictOutcome).toBeUndefined();
    expect(retainSpy).not.toHaveBeenCalled();
  });

  it("replaces thrown retention errors and update failure footers with SPILL_LOSS_MESSAGE", async () => {
    const fixture = await createShellTempFixture();
    const spillPath = join(
      fixture.tempDirectory,
      "pi-bash-13572468ace0bdf1.log",
    );
    await writeFile(spillPath, "partial line bytes\n");

    const failingShell = createShell(() => {
      return Promise.reject(new Error("ENOSPC: private disk full"));
    });
    failingShell.update(
      makeBashUpdateFromOptions({
        toolCallId: "thrown-disk-loss",
        fullOutputPath: spillPath,
      }),
    );
    const thrownLossResult = await failingShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "thrown-disk-loss",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${spillPath}]\n\nCommand timed out after 6 seconds`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const thrownLossText = readResultText(thrownLossResult);
    expect(thrownLossText).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand timed out after 6 seconds`,
    );
    expect(thrownLossText).not.toContain(spillPath);
    expect(thrownLossText).not.toContain("ENOSPC");
    expect(failingShell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 6,
    });

    const retainSpy = vi.fn(retainSpill);
    const updateErrorShell = createShell(retainSpy);
    updateErrorShell.update(
      makeBashUpdateFromOptions({
        toolCallId: "update-error",
        fullOutputError: "EACCES: raw temp error",
      }),
    );
    const updateErrorResult = await updateErrorShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "update-error",
        text: "tail\n\n[Showing lines 1-2000 of 3000. Could not save the full output: EACCES: raw temp error]\n\nCommand timed out after 8 seconds",
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    expect(readResultText(updateErrorResult)).toBe(
      `tail\n\n[Showing lines 1-2000 of 3000. ${SPILL_LOSS_MESSAGE}]\n\nCommand timed out after 8 seconds`,
    );
    expect(retainSpy).not.toHaveBeenCalled();
  });
});
