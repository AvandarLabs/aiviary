import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertCanonicalSchedule,
  assertNoTaskOverride,
  buildSchedule,
  INNER_AGENT_SECONDS,
  INNER_VERIFIER_SECONDS,
  loadOuterTasks,
  loadScheduleManifest,
  OUTER_TASKS,
  TOTAL_AGENT_SECONDS,
} from "./schedule.ts";
import type { Slot } from "./schedule.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const TEST_COMMON_ID = "a".repeat(64);

/** Creates a temp copy of `evals/magpie` for schedule tampering tests. */
async function _copyEvals(): Promise<string> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-schedule-test-")),
  );
  await mkdir(join(root, "evals"), { recursive: true });
  await cp(join(REPO_ROOT, "evals", "magpie"), join(root, "evals", "magpie"), {
    recursive: true,
  });
  return root;
}

describe("schedule and pairing contract", () => {
  it("runs both smoke pairs before repeats", () => {
    const slots = buildSchedule(TEST_COMMON_ID);
    const totalSeconds = slots.reduce((sum, slot) => {
      return sum + slot.agentSeconds;
    }, 0);

    expect(
      slots.slice(0, 4).map((slot) => {
        return slot.task;
      }),
    ).toEqual([
      "inclusive-date-filter",
      "inclusive-date-filter",
      "constraints-scheduling",
      "constraints-scheduling",
    ]);
    expect(slots).toHaveLength(22);
    expect(totalSeconds).toBe(10800);
    expect(TOTAL_AGENT_SECONDS).toBe(10800);

    const innerSlots = slots.filter((slot) => {
      return slot.tier === "inner";
    });
    const outerSlots = slots.filter((slot) => {
      return slot.tier === "outer";
    });
    expect(innerSlots).toHaveLength(16);
    expect(outerSlots).toHaveLength(6);
    expect(
      innerSlots.reduce((sum, slot) => {
        return sum + slot.agentSeconds;
      }, 0),
    ).toBe(4800);
    expect(
      outerSlots.reduce((sum, slot) => {
        return sum + slot.agentSeconds;
      }, 0),
    ).toBe(6000);
    innerSlots.forEach((slot) => {
      expect(slot.agentSeconds).toBe(INNER_AGENT_SECONDS);
      expect(slot.verifierSeconds).toBe(INNER_VERIFIER_SECONDS);
    });

    // Verify exact 11-pair interleaved order and AB/BA counterbalancing.
    const pairSummaries = Array.from({ length: 11 }, (_, idx) => {
      const first = slots[idx * 2];
      const second = slots[idx * 2 + 1];
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(first?.pairId).toBe(second?.pairId);
      expect(first?.tier).toBe(second?.tier);
      expect(first?.task).toBe(second?.task);
      expect(first?.digest).toBe(second?.digest);
      expect(first?.round).toBe(second?.round);
      expect(first?.commonId).toBe(TEST_COMMON_ID);
      expect(second?.commonId).toBe(TEST_COMMON_ID);
      expect(first?.agentSeconds).toBe(second?.agentSeconds);
      expect(first?.verifierSeconds).toBe(second?.verifierSeconds);
      expect(first?.model).toBe(second?.model);
      expect(first?.clock).toBe("UTC");
      expect(first?.runtime).toBe(second?.runtime);
      expect(first?.order).toBe(idx * 2 + 1);
      expect(second?.order).toBe(idx * 2 + 2);
      const ab = `${first?.arm === "bare-pi" ? "A" : "B"}${second?.arm === "bare-pi" ? "A" : "B"}`;
      return `${first?.tier}:r${first?.round}:${first?.task}:${ab}`;
    });
    expect(pairSummaries).toEqual([
      "inner:r1:inclusive-date-filter:AB",
      "outer:r1:constraints-scheduling:AB",
      "inner:r1:stable-dedupe:BA",
      "inner:r1:csv-quoted-fields:AB",
      "inner:r1:cli-exit-status:BA",
      "inner:r2:inclusive-date-filter:BA",
      "inner:r2:stable-dedupe:AB",
      "inner:r2:csv-quoted-fields:BA",
      "inner:r2:cli-exit-status:AB",
      "outer:r1:log-summary-date-ranges:BA",
      "outer:r1:multi-source-data-merger:AB",
    ]);

    // Check pinned outer digests and budgets match manifest.
    const outerManifest = loadOuterTasks(REPO_ROOT);
    expect(
      outerManifest.tasks.map((task) => {
        return { id: task.id, digest: task.digest, agent: task.agentSeconds };
      }),
    ).toEqual([
      {
        id: "constraints-scheduling",
        digest:
          "sha256:91dd6f87e1ee508328d5aafbd99a6bd1ccc47bc22671b4aaa4060bda492deb53",
        agent: 1200,
      },
      {
        id: "log-summary-date-ranges",
        digest:
          "sha256:27b074a2f10fff7606e096f3abd8dced418ad8fda0f53d88acbe477f2d9ceaf6",
        agent: 900,
      },
      {
        id: "multi-source-data-merger",
        digest:
          "sha256:70367c38732e1beda7b229968a48d60242277c2fa4db91339c3f064c4c230d49",
        agent: 900,
      },
    ]);
    expect(OUTER_TASKS).toHaveLength(3);

    const scheduleManifest = loadScheduleManifest(REPO_ROOT);
    expect(scheduleManifest.excludedFromAgentCeiling).toEqual([
      "staging",
      "model-warm-up",
      "calibration",
      "verifier",
      "drain",
      "cleanup",
    ]);
  });

  it("rejects extra slots, unequal inputs, and digest, budget, or task overrides", async () => {
    expect(() => {
      buildSchedule("not-a-sha256");
    }).toThrow();

    const valid = buildSchedule(TEST_COMMON_ID);
    expect(() => {
      assertCanonicalSchedule(valid, TEST_COMMON_ID);
    }).not.toThrow();

    // Extra slot rejected.
    const extra: Slot[] = [...valid, structuredClone(valid[0] as Slot)];
    expect(() => {
      assertCanonicalSchedule(extra, TEST_COMMON_ID);
    }).toThrow();

    // Unequal digest between adjacent paired arms rejected.
    const unequalDigest = structuredClone(valid);
    const second = unequalDigest[1];
    if (second !== undefined) {
      second.digest = `sha256:${"f".repeat(64)}`;
    }
    expect(() => {
      assertCanonicalSchedule(unequalDigest, TEST_COMMON_ID);
    }).toThrow();

    // Budget override rejected.
    const badBudget: unknown[] = structuredClone(valid);
    const first = badBudget[0] as { agentSeconds?: number } | undefined;
    if (first !== undefined) {
      first.agentSeconds = 600;
    }
    expect(() => {
      assertCanonicalSchedule(badBudget, TEST_COMMON_ID);
    }).toThrow();

    // Model override rejected.
    const badModel: unknown[] = structuredClone(valid);
    const third = badModel[2] as { model?: string } | undefined;
    if (third !== undefined) {
      third.model = "ollama/other-model";
    }
    expect(() => {
      assertCanonicalSchedule(badModel, TEST_COMMON_ID);
    }).toThrow();

    // Arbitrary task lists, globs, and model overrides rejected.
    expect(() => {
      assertNoTaskOverride({ tasks: ["inclusive-*"] });
    }).toThrow();
    expect(() => {
      assertNoTaskOverride({ tasks: ["inclusive-date-filter"] });
    }).toThrow();
    expect(() => {
      assertNoTaskOverride({ model: "ollama/other" });
    }).toThrow();
    expect(() => {
      assertNoTaskOverride({ model: "ollama/inkling-2-mini-128k" });
    }).not.toThrow();

    // Tampered outer/tasks.v1.json and schedule.v1.json rejected.
    const copyRoot = await _copyEvals();
    try {
      const outerPath = join(
        copyRoot,
        "evals",
        "magpie",
        "outer",
        "tasks.v1.json",
      );
      const originalOuter = await readFile(outerPath, "utf8");
      await writeFile(outerPath, originalOuter.replace("1200", "1500"), "utf8");
      expect(() => {
        buildSchedule(TEST_COMMON_ID, { root: copyRoot });
      }).toThrow();
      await writeFile(outerPath, originalOuter, "utf8");

      const schedPath = join(copyRoot, "evals", "magpie", "schedule.v1.json");
      const originalSched = await readFile(schedPath, "utf8");
      await writeFile(schedPath, originalSched.replace("300", "301"), "utf8");
      expect(() => {
        buildSchedule(TEST_COMMON_ID, { root: copyRoot });
      }).toThrow();
    } finally {
      await rm(copyRoot, { recursive: true, force: true });
    }
  });
});
