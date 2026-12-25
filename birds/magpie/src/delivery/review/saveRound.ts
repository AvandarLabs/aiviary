import type { RoundRecord } from "../records/delivery.types.ts";
import type { DeliveryContext } from "../runStep/runStep.types.ts";

/**
 * Saves a review round in place of its older version.
 *
 * A new round ends the one before it, whose findings must be settled by then.
 */
export async function saveRound(
  options: Readonly<{ context: DeliveryContext; round: RoundRecord }>,
): Promise<RoundRecord> {
  const { context, round } = options;
  await context.save((record) => {
    const earlierRounds = record.rounds
      .filter((candidate) => {
        return candidate.round < round.round;
      })
      .map((earlierRound) => {
        return earlierRound.status === "open"
          ? { ...earlierRound, status: "ended" as const }
          : earlierRound;
      });
    return { ...record, rounds: [...earlierRounds, round] };
  });
  return round;
}
