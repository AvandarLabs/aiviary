import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseVerifierTestCounts } from "../outer.ts";
import {
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  runOuterVerifierTestCase,
} from "./outerTestHelpers.ts";

const SESSION_BANNER =
  "============================= test session starts ==============================";

describe("outer verifier pytest session and CTRF reconciliation", () => {
  it("detects unexplained collection gaps and honors explicit deselection", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const runCase = (options: {
      name: string;
      stdoutText: string;
      ctrf?: Record<string, unknown>;
    }) => {
      return runOuterVerifierTestCase({
        tempRoot,
        slot,
        taskDir,
        instructionSha256,
        ...options,
      });
    };
    try {
      expect(
        parseVerifierTestCounts({
          stdoutText: `${SESSION_BANNER}\ncollected 3 items\n\n=== 2 passed in 0.10s ===\n`,
        }),
      ).toBeUndefined();
      expect(
        parseVerifierTestCounts({
          stdoutText:
            "collecting ... collected 3 items\n=== 2 passed in 0.10s ===\n",
        }),
      ).toBeUndefined();
      const underAccounted = await runCase({
        name: "pytest-only-unexplained-collected-gap",
        stdoutText: `${SESSION_BANNER}\ncollected 3 items\n\ntests/test_outputs.py ..\n=== 2 passed in 0.10s ===\n`,
      });
      expect(underAccounted.valid).toBe(false);
      expect(underAccounted.grade.outcome).toBe("fault");
      expect(underAccounted.grade.reasonCodes).toContain("grader_failed");

      const deselected = await runCase({
        name: "pytest-only-explicit-deselected",
        stdoutText: `${SESSION_BANNER}\ncollecting ... collected 3 items / 1 deselected / 2 selected\n\ntests/test_outputs.py ..\n=== 2 passed, 1 deselected in 0.10s ===\n`,
      });
      expect(deselected.valid).toBe(true);
      expect(deselected.grade.outcome).toBe("pass");
      expect(deselected.grade.collected).toEqual({
        status: "observed",
        value: 2,
      });
      expect(
        parseVerifierTestCounts({
          stdoutText:
            "collected 3 items\n=== 2 passed, 1 deselected in 0.10s ===\n",
        }),
      ).toEqual({ collected: 2, passed: 2, failed: 0 });
      expect(
        parseVerifierTestCounts({
          stdoutText: `${SESSION_BANNER}\ncollected 5 items\n=== 5 passed in 0.10s ===\n${SESSION_BANNER}\n=== 2 passed in 0.10s ===\n`,
        }),
      ).toEqual({ collected: 2, passed: 2, failed: 0 });
      expect(
        parseVerifierTestCounts({
          stdoutText:
            "collected 5 items / 2 deselected / 3 selected\n=== 3 passed, 1 deselected in 0.10s ===\n",
        }),
      ).toBeUndefined();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("faults on unfinished follow-up sessions and accepts agreeing single-session CTRF", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const runCase = (options: {
      name: string;
      stdoutText: string;
      ctrf?: Record<string, unknown>;
    }) => {
      return runOuterVerifierTestCase({
        tempRoot,
        slot,
        taskDir,
        instructionSha256,
        ...options,
      });
    };
    const staleSessionStdout = `${SESSION_BANNER}\ncollected 1 item\n\ntests/test_outputs.py .\n=== 1 passed in 0.10s ===\n${SESSION_BANNER}\ncollected 3 items\n`;
    const headerOnlyStdout = `${SESSION_BANNER}\ncollected 3 items\n\ntests/test_outputs.py ...\n`;
    const ctrfThreePassed = {
      results: { summary: { tests: 3, passed: 3, failed: 0 } },
    };
    try {
      expect(
        parseVerifierTestCounts({ stdoutText: staleSessionStdout }),
      ).toBeUndefined();
      const staleRow = await runCase({
        name: "stale-earlier-session-with-unfinished-final",
        stdoutText: staleSessionStdout,
      });
      expect(staleRow.valid).toBe(false);
      expect(staleRow.grade.outcome).toBe("fault");
      expect(staleRow.grade.reasonCodes).toContain("grader_failed");

      const bannerlessUnfinished = await runCase({
        name: "bannerless-unfinished-final-session",
        stdoutText: "=== 1 passed in 0.10s ===\ncollected 3 items\n",
      });
      expect(bannerlessUnfinished.valid).toBe(false);
      expect(bannerlessUnfinished.grade.outcome).toBe("fault");

      const completedSecond = await runCase({
        name: "completed-second-session",
        stdoutText: `${staleSessionStdout}\ntests/test_outputs.py ...\n=== 3 passed in 0.15s ===\n`,
      });
      expect(completedSecond.valid).toBe(true);
      expect(completedSecond.grade.collected).toEqual({
        status: "observed",
        value: 3,
      });

      expect(
        parseVerifierTestCounts({
          stdoutText: headerOnlyStdout,
          ctrfJson: JSON.stringify(ctrfThreePassed),
        }),
      ).toEqual({ collected: 3, passed: 3, failed: 0 });
      const ctrfNoSummaryRow = await runCase({
        name: "ctrf-agrees-without-stdout-summary",
        stdoutText: headerOnlyStdout,
        ctrf: ctrfThreePassed,
      });
      expect(ctrfNoSummaryRow.valid).toBe(true);
      expect(ctrfNoSummaryRow.grade.collected).toEqual({
        status: "observed",
        value: 3,
      });

      const deselectedHeaderOnly = await runCase({
        name: "ctrf-agrees-deselected-no-summary",
        stdoutText: `${SESSION_BANNER}\ncollecting ... collected 3 items / 1 deselected / 2 selected\n\ntests/test_outputs.py ..\n`,
        ctrf: { results: { summary: { tests: 2, passed: 2, failed: 0 } } },
      });
      expect(deselectedHeaderOnly.valid).toBe(true);
      expect(deselectedHeaderOnly.grade.outcome).toBe("pass");

      const ctrfMismatch = {
        results: { summary: { tests: 2, passed: 2, failed: 0 } },
      };
      expect(
        parseVerifierTestCounts({
          stdoutText: headerOnlyStdout,
          ctrfJson: JSON.stringify(ctrfMismatch),
        }),
      ).toBeUndefined();
      const ctrfMismatchRow = await runCase({
        name: "ctrf-mismatches-collected-header",
        stdoutText: headerOnlyStdout,
        ctrf: ctrfMismatch,
      });
      expect(ctrfMismatchRow.valid).toBe(false);
      expect(ctrfMismatchRow.grade.reasonCodes).toContain("grader_failed");

      const staleCtrfRow = await runCase({
        name: "stale-ctrf-mismatches-final-session",
        stdoutText: staleSessionStdout,
        ctrf: { results: { summary: { tests: 1, passed: 1, failed: 0 } } },
      });
      expect(staleCtrfRow.valid).toBe(false);
      expect(staleCtrfRow.grade.reasonCodes).toContain("grader_failed");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects retained CTRF on same-size retry without summary while preserving single-session CTRF", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const runCase = (options: {
      name: string;
      stdoutText: string;
      ctrf?: Record<string, unknown>;
    }) => {
      return runOuterVerifierTestCase({
        tempRoot,
        slot,
        taskDir,
        instructionSha256,
        ...options,
      });
    };
    const onePassCtrf = {
      results: { summary: { tests: 1, passed: 1, failed: 0 } },
    };
    const sameSizeHeaderOnly = `${SESSION_BANNER}\ncollected 1 item\n\nunit.py . [100%]\n=== 1 passed in 0.10s ===\n${SESSION_BANNER}\ncollected 1 item\n`;
    try {
      expect(
        parseVerifierTestCounts({
          stdoutText: sameSizeHeaderOnly,
          ctrfJson: JSON.stringify(onePassCtrf),
        }),
      ).toBeUndefined();
      const sameSizeHeaderRow = await runCase({
        name: "same-size-header-only",
        stdoutText: sameSizeHeaderOnly,
        ctrf: onePassCtrf,
      });
      expect(sameSizeHeaderRow.valid).toBe(false);
      expect(sameSizeHeaderRow.grade.reasonCodes).toContain("grader_failed");

      const sameSizeFailedRow = await runCase({
        name: "same-size-failed-progress",
        stdoutText: `${sameSizeHeaderOnly}unit.py F [100%]\n`,
        ctrf: onePassCtrf,
      });
      expect(sameSizeFailedRow.valid).toBe(false);
      expect(sameSizeFailedRow.grade.reasonCodes).toContain("grader_failed");

      const bannerlessSummaryRow = await runCase({
        name: "bannerless-after-summary",
        stdoutText:
          "=== 1 passed in 0.10s ===\ncollected 1 item\nunit.py F [100%]\n",
        ctrf: onePassCtrf,
      });
      expect(bannerlessSummaryRow.valid).toBe(false);
      expect(bannerlessSummaryRow.grade.reasonCodes).toContain("grader_failed");

      expect(
        parseVerifierTestCounts({
          stdoutText: `collected 1 item\n=== 1 passed in 0.10s ===\n${SESSION_BANNER}\ncollected 1 item\nunit.py F [100%]\n`,
          ctrfJson: JSON.stringify(onePassCtrf),
        }),
      ).toBeUndefined();
      expect(
        parseVerifierTestCounts({
          stdoutText:
            "collected 1 item\nunit.py . [100%]\ncollected 1 item\nunit.py F [100%]\n",
          ctrfJson: JSON.stringify(onePassCtrf),
        }),
      ).toBeUndefined();
      expect(
        parseVerifierTestCounts({
          stdoutText: `${SESSION_BANNER}\ncollected 1 item\n=== 1 passed in 0.10s ===\n${SESSION_BANNER}\nImportError: boom\n`,
          ctrfJson: JSON.stringify(onePassCtrf),
        }),
      ).toBeUndefined();

      const singleSessionRow = await runCase({
        name: "single-session-header-ctrf",
        stdoutText: `Installing verifier tools...\n${SESSION_BANNER}\ncollected 1 item\n\nunit.py . [100%]\n`,
        ctrf: onePassCtrf,
      });
      expect(singleSessionRow.valid).toBe(true);
      expect(singleSessionRow.grade.outcome).toBe("pass");

      const secondAnchoredRow = await runCase({
        name: "same-size-second-anchored",
        stdoutText: `${sameSizeHeaderOnly}unit.py . [100%]\n=== 1 passed in 0.12s ===\n`,
        ctrf: onePassCtrf,
      });
      expect(secondAnchoredRow.valid).toBe(true);
      expect(secondAnchoredRow.grade.outcome).toBe("pass");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("reconciles bannerless retries against the last collection header before checking summary or CTRF", async () => {
    const tempRoot = await createOuterTempRoot();
    const slot = firstOuterSlot();
    const { taskDir, instructionSha256 } = await createFakeTaskDir(
      tempRoot,
      slot.task,
    );
    const runCase = (options: {
      name: string;
      stdoutText: string;
      ctrf?: Record<string, unknown>;
    }) => {
      return runOuterVerifierTestCase({
        tempRoot,
        slot,
        taskDir,
        instructionSha256,
        ...options,
      });
    };
    const twoHeaders = "collected 1 item\ncollected 3 items\n";
    const onePassCtrf = {
      results: { summary: { tests: 1, passed: 1, failed: 0 } },
    };
    const summaryOnePass = `${twoHeaders}=== 1 passed in 0.10s ===\n`;
    const summaryThreePass = `${twoHeaders}=== 3 passed in 0.10s ===\n`;
    try {
      expect(
        parseVerifierTestCounts({
          stdoutText: twoHeaders,
          ctrfJson: JSON.stringify(onePassCtrf),
        }),
      ).toBeUndefined();
      const row1 = await runCase({
        name: "bannerless-ctrf-one-of-three",
        stdoutText: twoHeaders,
        ctrf: onePassCtrf,
      });
      expect(row1.valid).toBe(false);
      expect(row1.grade.reasonCodes).toContain("grader_failed");

      expect(
        parseVerifierTestCounts({ stdoutText: summaryOnePass }),
      ).toBeUndefined();
      const row2 = await runCase({
        name: "bannerless-summary-one-of-three",
        stdoutText: summaryOnePass,
      });
      expect(row2.valid).toBe(false);
      expect(row2.grade.reasonCodes).toContain("grader_failed");

      expect(parseVerifierTestCounts({ stdoutText: summaryThreePass })).toEqual(
        { collected: 3, passed: 3, failed: 0 },
      );
      const row3 = await runCase({
        name: "bannerless-summary-three-of-three",
        stdoutText: summaryThreePass,
      });
      expect(row3.valid).toBe(true);
      expect(row3.grade.collected).toEqual({ status: "observed", value: 3 });

      const row3WithCtrf = await runCase({
        name: "bannerless-summary-with-agreeing-ctrf",
        stdoutText: summaryThreePass,
        ctrf: { results: { summary: { tests: 3, passed: 3, failed: 0 } } },
      });
      expect(row3WithCtrf.valid).toBe(true);
      expect(row3WithCtrf.grade.collected).toEqual({
        status: "observed",
        value: 3,
      });

      expect(
        parseVerifierTestCounts({
          stdoutText:
            "collected 1 item\ncollecting ... collected 5 items / 2 deselected / 3 selected\n=== 3 passed, 2 deselected in 0.10s ===\n",
        }),
      ).toEqual({ collected: 3, passed: 3, failed: 0 });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
