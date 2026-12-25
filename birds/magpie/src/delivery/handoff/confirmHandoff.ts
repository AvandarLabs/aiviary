import type { Offer } from "../records/delivery.types.ts";
import type { DeliveryTerminal } from "../runDelivery/runDelivery.types.ts";

/** What a person wants to do with a finished build. */
export type HandoffChoice = "leave" | "open" | "close";

/** Leaving comes first, so that a stray Enter changes nothing. */
function _createChoices(
  offer: Readonly<Offer>,
): ReadonlyArray<{ label: string; choice: HandoffChoice }> {
  return [
    { label: "Leave as is", choice: "leave" },
    ...(offer.kind === "none"
      ? []
      : [
          {
            label:
              offer.kind === "draft"
                ? "Open draft pull request"
                : "Open pull request",
            choice: "open" as const,
          },
        ]),
    { label: "Close without a pull request", choice: "close" },
  ];
}

/**
 * Asks on the terminal what should happen with a finished build.
 *
 * Escape, Ctrl-C, and any unknown answer leave it as it is.
 */
export async function confirmHandoff(
  options: Readonly<{
    offer: Offer;
    signal: AbortSignal;
    terminal: DeliveryTerminal;
  }>,
): Promise<HandoffChoice> {
  const { offer, signal, terminal } = options;
  const choices = _createChoices(offer);
  const answerIndex = await terminal.select({
    question: "What should happen with this build?",
    options: choices.map(({ label }) => {
      return label;
    }),
    signal,
  });
  return choices[answerIndex ?? 0]?.choice ?? "leave";
}
