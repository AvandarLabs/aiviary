import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createShell } from "../createShell.ts";
import {
  cleanupShellTempFixtures,
  createShellTempFixture,
} from "../retainSpill/__tests__/retainSpillTestHelpers.ts";
import {
  createSampleUsage,
  makeBashResultFromOptions,
  makeBashUpdateFromOptions,
  readResultFullOutputPath,
  readResultText,
} from "./createShellTestHelpers.ts";

afterEach(cleanupShellTempFixtures);

describe("createShell spill retention and footer rewriting", () => {
  it("retains spills on normal and nonzero results, preserving tail, structured 1 MiB bound, usage, and marker-like stdout", async () => {
    const fixture = await createShellTempFixture();
    const smallStructuredSpill = join(
      fixture.tempDirectory,
      "pi-bash-aaaabbbbccccdddd.log",
    );
    const largeStructuredSpill = join(
      fixture.tempDirectory,
      "pi-bash-eeeeffff00001111.log",
    );
    const partialLineSpill = join(
      fixture.tempDirectory,
      "pi-bash-2222333344445555.log",
    );
    await Promise.all([
      writeFile(smallStructuredSpill, "full utf8 \u00e9 \u{1f985} output\n"),
      writeFile(largeStructuredSpill, "large output exceeding 1 MiB\n"),
      writeFile(partialLineSpill, "single overlong line payload\n"),
    ]);

    const shell = createShell();
    const sampleUsage = createSampleUsage();

    const stdoutWithMarker = `prefix \u{1f985}\n\n[Showing lines 1-5 of 50. Full output: ${smallStructuredSpill}]\nactual tail line`;
    const smallEvent = makeBashResultFromOptions({
      toolCallId: "ok-small-structured",
      text: `${stdoutWithMarker}\n\n[Showing lines 501-2500 of 2500. Full output: ${smallStructuredSpill}]`,
      details: {
        fullOutputPath: smallStructuredSpill,
      },
      structuredContent: {
        output: "full utf8 \u00e9 \u{1f985} output\n",
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 0.4,
      },
      usage: sampleUsage,
    });
    const originalSmallText = readResultText(smallEvent);

    const smallResult = await shell.finish({
      event: smallEvent,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    expect(readResultText(smallEvent)).toBe(originalSmallText);
    expect(smallResult).toBeDefined();
    const retainedSmallPath = readResultFullOutputPath(smallResult);
    expect(retainedSmallPath).toBeDefined();
    expect(retainedSmallPath).not.toBe(smallStructuredSpill);
    const rewrittenSmallText = readResultText(smallResult);
    expect(rewrittenSmallText).toBe(
      `${stdoutWithMarker}\n\n[Showing lines 501-2500 of 2500. Full output: ${retainedSmallPath}]`,
    );
    expect(smallResult?.structuredContent).toEqual({
      output: "full utf8 \u00e9 \u{1f985} output\n",
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0.4,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        smallResult?.structuredContent,
        "full_output_path",
      ),
    ).toBe(false);
    expect(smallResult?.isError).toBe(false);
    expect(smallResult?.usage).toEqual(sampleUsage);
    expect(shell.lastFailure()).toBeUndefined();

    const boundedStructuredOutput =
      "head\n\n[... 500000 bytes omitted ...]\n\ntail";
    const largeEvent = makeBashResultFromOptions({
      toolCallId: "nonzero-large-structured",
      text: `tail bytes\n\n[Showing lines 10-200 of 200 (50.0KB limit). Full output: ${largeStructuredSpill}]\n\nCommand exited with code 2`,
      isError: true,
      details: { fullOutputPath: largeStructuredSpill },
      structuredContent: {
        output: boundedStructuredOutput,
        truncated: true,
        full_output_path: largeStructuredSpill,
        exit_code: 2,
        wall_time_seconds: 1.7,
      },
      usage: sampleUsage,
    });
    const largeResult = await shell.finish({
      event: largeEvent,
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retainedLargePath = readResultFullOutputPath(largeResult);
    expect(retainedLargePath).toBeDefined();
    expect(readResultText(largeResult)).toBe(
      `tail bytes\n\n[Showing lines 10-200 of 200 (50.0KB limit). Full output: ${retainedLargePath}]\n\nCommand exited with code 2`,
    );
    expect(largeResult?.structuredContent).toEqual({
      output: boundedStructuredOutput,
      truncated: true,
      full_output_path: retainedLargePath,
      exit_code: 2,
      wall_time_seconds: 1.7,
    });
    expect(largeResult?.isError).toBe(true);
    expect(largeResult?.usage).toEqual(sampleUsage);
    expect(shell.lastFailure()).toEqual({
      kind: "exit",
      exitCode: 2,
      outputPath: retainedLargePath,
    });

    const partialResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "partial-last-line",
        text: `partial line tail\n\n[Showing last 50.0KB of line 1 (line is 120.0KB). Full output: ${partialLineSpill}]`,
        details: { fullOutputPath: partialLineSpill },
        structuredContent: {
          output: "single overlong line payload\n",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const retainedPartialPath = readResultFullOutputPath(partialResult);
    expect(retainedPartialPath).toBeDefined();
    expect(readResultText(partialResult)).toBe(
      `partial line tail\n\n[Showing last 50.0KB of line 1 (line is 120.0KB). Full output: ${retainedPartialPath}]`,
    );
    expect(shell.lastFailure()).toEqual({
      kind: "exit",
      exitCode: 2,
      outputPath: retainedLargePath,
    });
  });

  it("retains spills for thrown timeout with background suffix and thrown abort using same-call update metadata", async () => {
    const fixture = await createShellTempFixture();
    const timeoutSpill = join(
      fixture.tempDirectory,
      "pi-bash-6666777788889999.log",
    );
    const abortSpill = join(
      fixture.tempDirectory,
      "pi-bash-9999888877776666.log",
    );
    await Promise.all([
      writeFile(timeoutSpill, "timed out full bytes\n"),
      writeFile(abortSpill, "aborted full bytes\n"),
    ]);

    const shell = createShell();
    const sampleUsage = createSampleUsage();
    const backgroundSuffix =
      "Command timed out after 2.5 seconds. The shell exited with code 0 after 0.3 seconds, but background processes it started kept writing output until the timeout.";

    shell.update(
      makeBashUpdateFromOptions({
        toolCallId: "timeout-background",
        fullOutputPath: timeoutSpill,
      }),
    );
    const timeoutResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "timeout-background",
        text: `background tail\n\n[Showing lines 100-2100 of 2100 (50.0KB limit). Full output: ${timeoutSpill}]\n\n${backgroundSuffix}`,
        isError: true,
        details: {},
        usage: sampleUsage,
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retainedTimeoutPath = readResultFullOutputPath(timeoutResult);
    expect(retainedTimeoutPath).toBeDefined();
    expect(readResultText(timeoutResult)).toBe(
      `background tail\n\n[Showing lines 100-2100 of 2100 (50.0KB limit). Full output: ${retainedTimeoutPath}]\n\n${backgroundSuffix}`,
    );
    expect(timeoutResult?.isError).toBe(true);
    expect(timeoutResult?.usage).toEqual(sampleUsage);
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 2.5,
      shellExitCode: 0,
      outputPath: retainedTimeoutPath,
    });

    shell.update(
      makeBashUpdateFromOptions({
        toolCallId: "abort-spill",
        fullOutputPath: abortSpill,
      }),
    );
    const abortResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "abort-spill",
        text: `abort tail\n\n[Showing lines 1-2000 of 2500. Full output: ${abortSpill}]\n\nCommand aborted`,
        isError: true,
        details: {},
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });

    const retainedAbortPath = readResultFullOutputPath(abortResult);
    expect(retainedAbortPath).toBeDefined();
    expect(readResultText(abortResult)).toBe(
      `abort tail\n\n[Showing lines 1-2000 of 2500. Full output: ${retainedAbortPath}]\n\nCommand aborted`,
    );
    expect(await readFile(retainedAbortPath!, "utf8")).toBe(
      "aborted full bytes\n",
    );
    expect(shell.lastFailure()).toEqual({
      kind: "timeout",
      timeoutSeconds: 2.5,
      shellExitCode: 0,
      outputPath: retainedTimeoutPath,
    });
  });

  it("retains spills whose partial-line footer reports B and MB sizes", async () => {
    const fixture = await createShellTempFixture();
    const spillPath = join(
      fixture.tempDirectory,
      "pi-bash-13572468ace0bdf1.log",
    );
    await writeFile(spillPath, "partial line bytes\n");

    const shell = createShell();
    const byteMbResult = await shell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "byte-mb-partial",
        text: `tail\n\n[Showing last 512B of line 1 (line is 1.2MB). Full output: ${spillPath}]`,
        details: { fullOutputPath: spillPath },
        structuredContent: {
          output: "partial line bytes\n",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.2,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const retainedByteMbPath = readResultFullOutputPath(byteMbResult);
    expect(retainedByteMbPath).toBeDefined();
    expect(readResultText(byteMbResult)).toBe(
      `tail\n\n[Showing last 512B of line 1 (line is 1.2MB). Full output: ${retainedByteMbPath}]`,
    );
  });

  it("Minor #2: only tracks per-call retained spill metadata when trackRetainedSpills is opted in", async () => {
    const fixture = await createShellTempFixture();
    const defaultSpillPath = join(
      fixture.tempDirectory,
      "pi-bash-aaaa1111bbbb2222.log",
    );
    const trackedSpillPath = join(
      fixture.tempDirectory,
      "pi-bash-cccc3333dddd4444.log",
    );
    await Promise.all([
      writeFile(defaultSpillPath, "ordinary model shell spill\n", "utf8"),
      writeFile(trackedSpillPath, "evidence check shell spill\n", "utf8"),
    ]);

    const ordinaryShell = createShell();
    const ordinaryResult = await ordinaryShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "ordinary-call",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${defaultSpillPath}]`,
        details: { fullOutputPath: defaultSpillPath },
        structuredContent: {
          output: "ordinary model shell spill\n",
          truncated: true,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const ordinaryRetainedPath = readResultFullOutputPath(ordinaryResult);
    expect(ordinaryRetainedPath).toBeDefined();
    expect(await readFile(ordinaryRetainedPath!, "utf8")).toBe(
      "ordinary model shell spill\n",
    );
    expect(ordinaryShell.takeRetainedSpill("ordinary-call")).toBeUndefined();

    const evidenceShell = createShell(undefined, {
      trackRetainedSpills: true,
    });
    const evidenceResult = await evidenceShell.finish({
      event: makeBashResultFromOptions({
        toolCallId: "evidence-call",
        text: `tail\n\n[Showing lines 1-2000 of 3000. Full output: ${trackedSpillPath}]`,
        details: { fullOutputPath: trackedSpillPath },
        structuredContent: {
          output: "evidence check shell spill\n",
          truncated: true,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }),
      workspace: fixture.workspace,
      directory: fixture.runDirectory,
    });
    const evidenceRetainedPath = readResultFullOutputPath(evidenceResult);
    expect(evidenceRetainedPath).toBeDefined();
    const taken = evidenceShell.takeRetainedSpill("evidence-call");
    expect(taken?.path).toBe(evidenceRetainedPath);
    expect(taken?.byteLength).toBe(
      BigInt(Buffer.byteLength("evidence check shell spill\n", "utf8")),
    );
    expect(evidenceShell.takeRetainedSpill("evidence-call")).toBeUndefined();
  });
});
