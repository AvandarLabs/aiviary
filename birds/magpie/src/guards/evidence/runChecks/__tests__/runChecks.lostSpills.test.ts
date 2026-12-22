import {
  chmod,
  copyFile,
  open,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../checkpoint/__tests__/checkpointTestHelpers.ts";
import { createFakeSafetyContext } from "../../../safety/__tests__/safetyTestHelpers.ts";
import { retainSpill } from "../../../shell/retainSpill/retainSpill.ts";
import { isFresh } from "../../ledger/ledgerHelpers.ts";
import { runChecks } from "../runChecks.ts";
import {
  createCheckRunHarness,
  makeBashToolResult,
  readLedgerResults,
} from "./runChecksTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("runChecks lost, missing, and tampered spill handling", () => {
  it("keeps a zero exit with a lost or missing spill unverified and stops the pass", async () => {
    // 1. Retention failure on exit 0.
    const lostHarness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx } = createFakeSafetyContext({
      cwd: lostHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const missingSpill = join(
      lostHarness.workspace.tmpDir,
      "pi-bash-deadbeef01234567.log",
    );
    const execute = vi.fn(async () => {
      return {
        content: [
          {
            type: "text",
            text: `all green\n\n[Showing lines 1-2000 of 3000. Full output: ${missingSpill}]`,
          },
        ],
        details: {
          truncation: {
            truncated: true,
            truncatedBy: "lines",
            content: "all green",
            totalLines: 3000,
            outputLines: 2000,
            totalBytes: 60_000,
            outputBytes: 40_000,
            lastLinePartial: false,
            firstLineExceedsLimit: false,
            maxLines: 2000,
            maxBytes: 51_200,
          },
          fullOutputPath: missingSpill,
        },
        structuredContent: {
          output: "all green",
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.2,
        },
      };
    });

    const lostPass = await runChecks({
      run: lostHarness.run,
      ledger: lostHarness.ledger,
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
        return { execute };
      },
    });

    expect(lostPass.complete).toBe(false);
    if (lostPass.complete) {
      throw new Error("Zero exit with lost spill must remain incomplete.");
    }
    expect(lostPass.failureKind).toBe("spill-lost");
    expect(execute).toHaveBeenCalledTimes(1);
    const lostRows = await readLedgerResults(lostHarness.ledger.path);
    expect(lostRows).toHaveLength(1);
    expect(lostRows[0]?.exitCode).toBe(0);
    expect(lostRows[0]?.truncated).toBe(true);
    expect(lostRows[0]?.spill).toEqual({ status: "lost" });
    expect(lostRows[0]?.tail).toBe("all green");
    expect(lostRows[0]?.tail).not.toContain(missingSpill);
    await lostHarness.ledger.finish({
      verdict: "unverified",
      reason: lostPass.reason,
      finalAttempt: 0,
      repairs: 0,
      finalDigest: "unknown",
      endedAt: "2026-12-21T12:02:00.000Z",
    });
    expect(await isFresh(lostHarness.ledger.ref)).toBe(false);

    // 2. Original spill error (ENOSPC) and missing required spill on exit 0.
    const origErrorHarness = await createCheckRunHarness({
      checks: [{ id: "unit", command: "pnpm test" }],
    });
    const { ctx: origCtx } = createFakeSafetyContext({
      cwd: origErrorHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const retainOrig = vi.fn(retainSpill);
    const rawSystemError =
      "ENOSPC: no space left on device, write '/private/secret/tmp/pi-bash-0123456789abcdef.log'";
    const origPass = await runChecks({
      run: origErrorHarness.run,
      ledger: origErrorHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: origCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: retainOrig,
      createBashTool: () => {
        return {
          execute: async () => {
            return {
              content: [
                {
                  type: "text",
                  text: `ok output\n\n[Showing lines 1-2000 of 3000. Could not save the full output: ${rawSystemError}]`,
                },
              ],
              details: {
                truncation: { truncated: true },
                fullOutputError: rawSystemError,
              },
              structuredContent: {
                output: "ok output",
                truncated: false,
                exit_code: 0,
                wall_time_seconds: 0.1,
              },
            };
          },
        };
      },
    });
    expect(origPass.complete).toBe(false);
    expect(retainOrig).not.toHaveBeenCalled();
    const origRows = await readLedgerResults(origErrorHarness.ledger.path);
    expect(origRows[0]?.exitCode).toBe(0);
    expect(origRows[0]?.spill).toEqual({ status: "lost" });
    expect(origRows[0]?.tail).toBe("ok output");
    expect(origRows[0]?.tail).not.toContain("ENOSPC");
    expect(origRows[0]?.tail).not.toContain("/private/secret");
    await origErrorHarness.ledger.close();

    // 3. Retained spill deleted during check 2 fails before pass publication.
    const deletedHarness = await createCheckRunHarness({
      checks: [
        { id: "first", command: "pnpm test" },
        { id: "second", command: "pnpm lint" },
      ],
    });
    const { ctx: deletedCtx } = createFakeSafetyContext({
      cwd: deletedHarness.workspace.cwd,
      mode: "print",
      hasUI: false,
    });
    const spillFile = join(
      deletedHarness.workspace.tmpDir,
      "pi-bash-1122334455667788.log",
    );
    await writeFile(spillFile, "full bytes\n", "utf8");
    let firstRetainedPath: string | undefined;
    const trackingRetain = vi.fn(async (options) => {
      const retained = await retainSpill(options);
      firstRetainedPath = retained.path;
      return retained;
    });
    let callCount = 0;
    const deletedPass = await runChecks({
      run: deletedHarness.run,
      ledger: deletedHarness.ledger,
      phase: "baseline",
      attempt: 0,
      ctx: deletedCtx,
      remainingMs: () => {
        return 60_000;
      },
      isCurrent: () => {
        return true;
      },
      retainSpill: trackingRetain,
      createBashTool: () => {
        return {
          execute: async () => {
            callCount += 1;
            if (callCount === 1) {
              return {
                content: [
                  {
                    type: "text",
                    text: `tail1\n\n[Showing lines 1-2000 of 3000. Full output: ${spillFile}]`,
                  },
                ],
                details: {
                  truncation: { truncated: true },
                  fullOutputPath: spillFile,
                },
                structuredContent: {
                  output: "full bytes\n",
                  truncated: false,
                  exit_code: 0,
                  wall_time_seconds: 0.1,
                },
              };
            }
            if (firstRetainedPath !== undefined) {
              await unlink(firstRetainedPath);
            }
            return makeBashToolResult({ exitCode: 0, text: "tail2" });
          },
        };
      },
    });
    expect(deletedPass.complete).toBe(false);
    if (deletedPass.complete) {
      throw new Error("Lost spill before publication must fail pass.");
    }
    expect(deletedPass.failureKind).toBe("spill-lost");
    await deletedHarness.ledger.close();

    // 4. Same-length edit, different-length truncation, and same-path inode
    // replacement on a retained spill during check 2 all fail closed as
    // spill-lost so a zero exit cannot certify.
    const tamperModes: Array<{
      label: string;
      tamper: (spillPath: string) => Promise<void>;
    }> = [
      {
        label: "same-length in-place edit",
        tamper: async (spillPath) => {
          const handle = await open(spillPath, "r+");
          try {
            const forged = Buffer.from("FAKE bytes\n", "utf8");
            await handle.write(forged, 0, forged.byteLength, 0);
          } finally {
            await handle.close();
          }
        },
      },
      {
        label: "different-length truncation",
        tamper: async (spillPath) => {
          const handle = await open(spillPath, "r+");
          try {
            await handle.truncate(4);
          } finally {
            await handle.close();
          }
        },
      },
      {
        label: "same-path replacement with identical bytes",
        tamper: async (spillPath) => {
          const copyPath = `${spillPath}.replacement`;
          await copyFile(spillPath, copyPath);
          await chmod(copyPath, 0o600);
          await rename(copyPath, spillPath);
        },
      },
    ];

    await tamperModes.reduce<Promise<void>>((previous, mode) => {
      return previous.then(async () => {
        const tamperHarness = await createCheckRunHarness({
          checks: [
            { id: "first", command: "pnpm test" },
            { id: "second", command: "pnpm lint" },
          ],
        });
        const { ctx: tamperCtx } = createFakeSafetyContext({
          cwd: tamperHarness.workspace.cwd,
          mode: "print",
          hasUI: false,
        });
        const sourceSpill = join(
          tamperHarness.workspace.tmpDir,
          "pi-bash-2233445566778899.log",
        );
        await writeFile(sourceSpill, "full bytes\n", "utf8");
        let capturedSpillPath: string | undefined;
        const tamperRetain = vi.fn(async (retainOptions) => {
          const retained = await retainSpill(retainOptions);
          capturedSpillPath = retained.path;
          return retained;
        });
        let execCalls = 0;
        const tamperPass = await runChecks({
          run: tamperHarness.run,
          ledger: tamperHarness.ledger,
          phase: "baseline",
          attempt: 0,
          ctx: tamperCtx,
          remainingMs: () => {
            return 60_000;
          },
          isCurrent: () => {
            return true;
          },
          retainSpill: tamperRetain,
          createBashTool: () => {
            return {
              execute: async () => {
                execCalls += 1;
                if (execCalls === 1) {
                  return {
                    content: [
                      {
                        type: "text",
                        text: `tail1\n\n[Showing lines 1-2000 of 3000. Full output: ${sourceSpill}]`,
                      },
                    ],
                    details: {
                      truncation: { truncated: true },
                      fullOutputPath: sourceSpill,
                    },
                    structuredContent: {
                      output: "full bytes\n",
                      truncated: false,
                      exit_code: 0,
                      wall_time_seconds: 0.1,
                    },
                  };
                }
                if (capturedSpillPath !== undefined) {
                  await mode.tamper(capturedSpillPath);
                }
                return makeBashToolResult({ exitCode: 0, text: "tail2" });
              },
            };
          },
        });
        expect(tamperPass.complete, mode.label).toBe(false);
        if (tamperPass.complete) {
          throw new Error(`Expected ${mode.label} to fail pass closed.`);
        }
        expect(tamperPass.failureKind, mode.label).toBe("spill-lost");
        await tamperHarness.ledger.close();
      });
    }, Promise.resolve());
  });
});
