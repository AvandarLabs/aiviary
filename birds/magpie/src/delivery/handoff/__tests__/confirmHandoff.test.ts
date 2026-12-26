import { describe, expect, it, vi } from "vitest";
import type { Offer } from "../../records/delivery.types.ts";
import { confirmHandoff } from "../confirmHandoff.ts";

const _READY: Offer = { kind: "ready" };
const _DRAFT: Offer = { kind: "draft", reasons: ["One reason."] };
const _NONE: Offer = { kind: "none", reasons: [{ reason: "No.", fix: "Do." }] };

/** Answers the menu with one index and returns its labels and the choice. */
async function _answer(
  options: Readonly<{ offer: Offer; answerIndex: number | undefined }>,
): Promise<{ labels: readonly string[]; choice: string }> {
  const { offer, answerIndex } = options;
  const select = vi.fn(async (_menu: { options: readonly string[] }) => {
    return answerIndex;
  });
  const { signal } = new AbortController();
  const choice = await confirmHandoff({ offer, signal, terminal: { select } });
  return { labels: select.mock.calls[0]?.[0].options ?? [], choice };
}

describe("confirmHandoff", () => {
  it.each<[Offer, string[]]>([
    [
      _READY,
      ["Leave as is", "Open pull request", "Close without a pull request"],
    ],
    [
      _DRAFT,
      [
        "Leave as is",
        "Open draft pull request",
        "Close without a pull request",
      ],
    ],
    [_NONE, ["Leave as is", "Close without a pull request"]],
  ])("offers what fits %j", async (offer, labels) => {
    expect((await _answer({ offer, answerIndex: 0 })).labels).toEqual(labels);
  });

  it.each<[Offer, number | undefined, string]>([
    [_READY, undefined, "leave"],
    [_READY, 0, "leave"],
    [_READY, 1, "open"],
    [_DRAFT, 1, "open"],
    [_READY, 2, "close"],
    [_NONE, 1, "close"],
    [_NONE, undefined, "leave"],
    [_READY, 9, "leave"],
  ])("understands %j with answer %s", async (offer, answerIndex, choice) => {
    expect((await _answer({ offer, answerIndex })).choice).toBe(choice);
  });
});
