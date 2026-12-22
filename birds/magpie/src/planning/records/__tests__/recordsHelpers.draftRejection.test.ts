import { describe, expect, it } from "vitest";
import { parseDraft } from "../recordsHelpers.ts";
import { createDraftPayload } from "./recordsTestHelpers.ts";

describe("parseDraft invalid links, fields, and paths", () => {
  it("rejects duplicate links, orphan tasks, omitted criteria, copied commands, empty methods, extra fields, and unsafe paths", () => {
    const invalidDrafts = [
      createDraftPayload({ approved: true }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Duplicate check link.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Duplicate manual link.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: { steps: "Run test", expected: "Sees error" },
                },
                {
                  criterionId: "C1",
                  manual: { steps: " Run test ", expected: " Sees error " },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Cover criteria.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
            {
              id: "T2",
              action: "Orphan task.",
              files: ["src/other.ts"],
              links: [],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Omit C2.",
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
              id: "T1",
              action: "Reference unknown criterion C3.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
                { criterionId: "C3", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Use copied command as checkId.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "pnpm test dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Include command extra field.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  checkId: "dates",
                  command: "pnpm test dates",
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Empty method.",
              files: ["src/date.ts"],
              links: [
                { criterionId: "C1" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Both checkId and manual.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  checkId: "dates",
                  manual: { steps: "Run", expected: "Pass" },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Blank manual steps.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: { steps: "   ", expected: "Sees error." },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Blank manual expected.",
              files: ["src/date.ts"],
              links: [
                {
                  criterionId: "C1",
                  manual: { steps: "Run node.", expected: "" },
                },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Unsafe target path.",
              files: ["../escape.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Protected target path.",
              files: [".env.production"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
      createDraftPayload({
        plan: {
          tasks: [
            {
              id: "T1",
              action: "Duplicate target file.",
              files: ["src/date.ts", "src/date.ts"],
              links: [
                { criterionId: "C1", checkId: "dates" },
                { criterionId: "C2", checkId: "dates" },
              ],
            },
          ],
        },
      }),
    ];

    invalidDrafts.forEach((payload) => {
      expect(() => {
        parseDraft({ text: JSON.stringify(payload), checkIds: ["dates"] });
      }).toThrow();
    });

    expect(() => {
      parseDraft({
        text: JSON.stringify(createDraftPayload()),
        checkIds: [],
      });
    }).toThrow();

    expect(() => {
      parseDraft({
        text: JSON.stringify(createDraftPayload()),
        checkIds: ["pnpm test dates"],
      });
    }).toThrow();
  });
});
