import { describe, expect, it } from "vitest";
import { deriveCoverage, parseDraft } from "../recordsHelpers.ts";
import { MAX_CRITERIA, MAX_TASKS } from "../recordsPathHelpers.ts";
import { createDraftPayload } from "./recordsTestHelpers.ts";

describe("parseDraft structure and deriveCoverage", () => {
  it("many-to-many", () => {
    const draft = parseDraft({
      text: JSON.stringify(createDraftPayload()),
      checkIds: ["dates"],
    });
    const rows = deriveCoverage(draft);

    expect(
      rows.map((row) => {
        return [row.criterionId, row.taskId];
      }),
    ).toEqual([
      ["C1", "T1"],
      ["C1", "T2"],
      ["C2", "T2"],
    ]);

    const manualRow = rows[1];
    expect(manualRow).toMatchObject({
      criterionId: "C1",
      taskId: "T2",
      method: "manual",
      verified: false,
    });
  });

  it("enforces 1 to 32 criteria and tasks, unique ordered IDs, and nonempty exclusions", () => {
    const maxCriteria = Array.from({ length: MAX_CRITERIA }, (_, index) => {
      return {
        id: `C${index + 1}`,
        statement: `Criterion statement ${index + 1}.`,
      };
    });
    const maxTasks = Array.from({ length: MAX_TASKS }, (_, index) => {
      return {
        id: `T${index + 1}`,
        action: `Implement criterion ${index + 1}.`,
        files: [`src/file-${index + 1}.ts`],
        links: [{ criterionId: `C${index + 1}`, checkId: "dates" }],
      };
    });

    const maxDraft = parseDraft({
      text: JSON.stringify({
        version: 1,
        spec: {
          goal: "Cover all 32 criteria across 32 tasks.",
          criteria: maxCriteria,
          exclusions: ["No unrelated refactors."],
        },
        plan: { tasks: maxTasks },
      }),
      checkIds: ["dates"],
    });
    expect(maxDraft.spec.criteria).toHaveLength(MAX_CRITERIA);
    expect(maxDraft.plan.tasks).toHaveLength(MAX_TASKS);

    expect(() => {
      parseDraft({
        text: JSON.stringify({
          version: 1,
          spec: {
            goal: "Too many criteria.",
            criteria: [
              ...maxCriteria,
              { id: "C33", statement: "Criterion 33." },
            ],
            exclusions: ["None extra."],
          },
          plan: { tasks: maxTasks },
        }),
        checkIds: ["dates"],
      });
    }).toThrow();

    expect(() => {
      parseDraft({
        text: JSON.stringify({
          version: 1,
          spec: {
            goal: "Too many tasks.",
            criteria: maxCriteria,
            exclusions: ["None extra."],
          },
          plan: {
            tasks: [
              ...maxTasks,
              {
                id: "T33",
                action: "Extra task.",
                files: ["src/extra.ts"],
                links: [{ criterionId: "C1", checkId: "dates" }],
              },
            ],
          },
        }),
        checkIds: ["dates"],
      });
    }).toThrow();

    const badStructurePayloads = [
      createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [],
          exclusions: ["No extras."],
        },
      }),
      createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [
            { id: "C1", statement: "Same statement." },
            { id: "C2", statement: " Same statement. " },
          ],
          exclusions: ["No extras."],
        },
      }),
      createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [{ id: "C2", statement: "Gap at C1." }],
          exclusions: ["No extras."],
        },
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Work.",
              files: ["src/date.ts"],
              links: [{ criterionId: "C2", checkId: "dates" }],
            },
          ],
        },
      }),
      createDraftPayload({
        spec: {
          goal: "Goal.",
          criteria: [{ id: "C1", statement: "Valid." }],
          exclusions: [],
        },
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Work.",
              files: ["src/date.ts"],
              links: [{ criterionId: "C1", checkId: "dates" }],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T2",
              action: "Gap at T1.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
    ];

    badStructurePayloads.forEach((payload) => {
      expect(() => {
        parseDraft({ text: JSON.stringify(payload), checkIds: ["dates"] });
      }).toThrow();
    });
  });
});
