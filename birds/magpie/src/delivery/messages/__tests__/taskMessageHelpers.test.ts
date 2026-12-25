import { describe, expect, it } from "vitest";
import { DELIVERY_TASKS } from "../../__tests__/buildRecordTestHelpers.ts";
import {
  MAX_FIRST_MESSAGE_BYTES,
  assertPlanFitsFirstMessage,
  buildFirstTaskMessage,
  buildNextTaskMessage,
  type TaskMessageDraft,
} from "../taskMessageHelpers.ts";

const _OBSERVATIONS = ["first", "second", "third"];

/** Creates the parts of a draft that a task message uses. */
function _createDraft(goal = "Refuse impossible dates."): TaskMessageDraft {
  return {
    spec: {
      goal,
      criteria: [
        { id: "C1", statement: "February 30 is refused." },
        { id: "C2", statement: "The message names the date." },
        { id: "C3", statement: "Other callers still work." },
      ],
      exclusions: ["Do not add time zones."],
    },
    plan: { tasks: DELIVERY_TASKS },
    selectedApproach: {
      questionId: "Q1",
      optionId: "B",
      label: "Return a typed result",
      consequences: "Callers check it.",
      source: "explicit",
    },
    assumptions: [],
    findings: _OBSERVATIONS.map((observation) => {
      return { observation, path: "src/date.ts", line: 1, excerpt: "return" };
    }),
  };
}

/** Reads the JSON block at the end of a message. */
function _readData(message: string): Record<string, unknown> {
  return JSON.parse(message.slice(message.indexOf("={") + 1)) as Record<
    string,
    unknown
  >;
}

/** Creates a draft whose first message has exactly `byteLength` bytes. */
function _createDraftOfSize(byteLength: number): TaskMessageDraft {
  const emptySize = Buffer.byteLength(
    buildFirstTaskMessage({ draft: _createDraft(""), taskIndex: 0 }),
  );
  const missingBytes = byteLength - emptySize;
  // Each é takes two bytes, so counting characters would allow far too much.
  const goal = `${"é".repeat(Math.floor(missingBytes / 2))}${"a".repeat(missingBytes % 2)}`;
  return _createDraft(goal);
}

describe("buildFirstTaskMessage", () => {
  it("carries the whole plan and names the first task", () => {
    const message = buildFirstTaskMessage({
      draft: _createDraft(),
      taskIndex: 0,
    });

    expect(message).toMatch(/criteria win/i);
    expect(message).toMatch(/Magpie runs the declared checks/);
    expect(message).toMatch(/Magpie handles Git/);
    expect(_readData(message)).toEqual({
      goal: "Refuse impossible dates.",
      chosenApproach: _createDraft().selectedApproach,
      assumptions: [],
      criteria: _createDraft().spec.criteria,
      exclusions: ["Do not add time zones."],
      findings: _createDraft().findings,
      omittedFindings: 0,
      tasks: DELIVERY_TASKS,
      currentTask: "T1",
    });
  });

  it("drops findings from the end only when the limit is passed", () => {
    const fitting = buildFirstTaskMessage({
      draft: _createDraftOfSize(MAX_FIRST_MESSAGE_BYTES),
      taskIndex: 0,
    });
    expect(Buffer.byteLength(fitting)).toBe(96 * 1024);
    expect(_readData(fitting)["omittedFindings"]).toBe(0);

    const cut = buildFirstTaskMessage({
      draft: _createDraftOfSize(MAX_FIRST_MESSAGE_BYTES + 1),
      taskIndex: 0,
    });
    expect(Buffer.byteLength(cut)).toBeLessThan(MAX_FIRST_MESSAGE_BYTES);
    expect(_readData(cut)).toMatchObject({
      omittedFindings: 1,
      findings: [{ observation: "first" }, { observation: "second" }],
    });
  });

  it("says what is finished and which changes to keep on a resume", () => {
    const acceptedChanges = [
      { path: "src/date.ts", change: "changed" as const },
    ];
    const message = buildFirstTaskMessage({
      draft: _createDraft(),
      taskIndex: 1,
      earlierWork: { finishedTasks: ["T1"], acceptedChanges },
    });

    expect(message).toMatch(/do not repeat them/i);
    expect(message).toMatch(/acceptedChanges.*Keep them/);
    expect(_readData(message)).toMatchObject({
      finishedTasks: ["T1"],
      acceptedChanges,
      omittedAcceptedChanges: 0,
      currentTask: "T2",
    });
  });

  it("drops accepted changes only after every finding", () => {
    const acceptedChanges = Array.from({ length: 5_000 }, (_value, index) => {
      return { path: `src/file-${index}.ts`, change: "added" as const };
    });
    const message = buildFirstTaskMessage({
      draft: _createDraft(),
      taskIndex: 1,
      earlierWork: { finishedTasks: ["T1"], acceptedChanges },
    });

    const size = Buffer.byteLength(message);
    expect(size).toBeLessThanOrEqual(MAX_FIRST_MESSAGE_BYTES);
    expect(size).toBeGreaterThan(MAX_FIRST_MESSAGE_BYTES - 100);
    const data = _readData(message);
    const kept = data["acceptedChanges"] as unknown[];
    expect(kept).toEqual(acceptedChanges.slice(0, kept.length));
    expect(data).toMatchObject({
      findings: [],
      omittedFindings: 3,
      omittedAcceptedChanges: 5_000 - kept.length,
    });
  });

  it("refuses at the start a plan that would not fit on a resume", () => {
    const createDraftWithoutFindings = (goal: string): TaskMessageDraft => {
      return { ..._createDraft(goal), findings: [] };
    };
    const emptySize = Buffer.byteLength(
      buildFirstTaskMessage({
        draft: createDraftWithoutFindings(""),
        taskIndex: 0,
      }),
    );
    const goal = "a".repeat(MAX_FIRST_MESSAGE_BYTES - emptySize);
    const draft = createDraftWithoutFindings(goal);

    buildFirstTaskMessage({ draft, taskIndex: 0 });
    expect(() => {
      assertPlanFitsFirstMessage(draft);
    }).toThrow(/too long for one message/);
    assertPlanFitsFirstMessage(createDraftWithoutFindings("Fix the date."));
  });

  it("refuses a plan that does not fit even without findings", () => {
    expect(() => {
      return buildFirstTaskMessage({
        draft: _createDraft("a".repeat(MAX_FIRST_MESSAGE_BYTES)),
        taskIndex: 0,
      });
    }).toThrow(/too long for one message/);
  });
});

describe("buildNextTaskMessage", () => {
  it("carries one task with its files and criteria", () => {
    const message = buildNextTaskMessage({
      draft: _createDraft(),
      taskIndex: 1,
    });

    expect(_readData(message)).toEqual({
      task: DELIVERY_TASKS[1],
      criteria: [
        { id: "C1", statement: "February 30 is refused." },
        { id: "C2", statement: "The message names the date." },
      ],
    });
    expect(message).not.toContain("Do not add time zones.");
  });
});
