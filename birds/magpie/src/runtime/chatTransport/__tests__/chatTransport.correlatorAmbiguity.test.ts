import { describe, expect, it } from "vitest";
import { createTurnCorrelator, hashChatPayload } from "../chatTransport.ts";

function _expectRetiredAndNextTurn(
  options: Readonly<{
    correlator: ReturnType<typeof createTurnCorrelator>;
    retiredToken: string;
    retiredHash: string;
  }>,
): void {
  const nextMessages = [{ role: "user", content: "next primary request" }];
  const nextHash = hashChatPayload({ messages: nextMessages });
  options.correlator.recordHeaderToken("next-primary-tok");
  options.correlator.beginPreparedTurn({ messages: nextMessages });
  expect(
    options.correlator.correlate({
      correlationToken: options.retiredToken,
      payloadHash: options.retiredHash,
    }),
  ).toEqual({ kind: "auxiliary" });
  expect(
    options.correlator.correlate({
      correlationToken: "unknown-tok",
      payloadHash: options.retiredHash,
    }),
  ).toMatchObject({ kind: "reject-ambiguous" });
  const nextPrimary = options.correlator.correlate({
    correlationToken: "next-primary-tok",
    payloadHash: nextHash,
  });
  expect(nextPrimary.kind).toBe("primary");
  if (nextPrimary.kind === "primary") {
    nextPrimary.onAttemptSettled(true);
  }
  expect(options.correlator.hasConfirmedPrimaryResponse()).toBe(true);
}

describe("createTurnCorrelator ambiguity rejection", () => {
  it.each(["primary-first", "summary-first"] as const)(
    "rejects both ambiguous pending headers when primary has a downstream edit (%s)",
    (order) => {
      const correlator = createTurnCorrelator();
      const preparedPrimary = [{ role: "user", content: "prepared primary" }];
      const editedHash = hashChatPayload({
        messages: [{ role: "user", content: "downstream edited primary" }],
      });
      const summaryHash = hashChatPayload({
        messages: [{ role: "user", content: "s".repeat(12_800) }],
      });

      correlator.recordHeaderToken("primary-tok");
      correlator.recordHeaderToken("summary-tok");
      correlator.beginPreparedTurn({ messages: preparedPrimary });

      const calls =
        order === "primary-first"
          ? [
              { correlationToken: "primary-tok", payloadHash: editedHash },
              { correlationToken: "summary-tok", payloadHash: summaryHash },
            ]
          : [
              { correlationToken: "summary-tok", payloadHash: summaryHash },
              { correlationToken: "primary-tok", payloadHash: editedHash },
            ];
      calls.forEach((call) => {
        expect(correlator.correlate(call)).toMatchObject({
          kind: "reject-ambiguous",
        });
        expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
      });
    },
  );

  it.each(["summary-first", "primary-first"] as const)(
    "rejects both ambiguous pending headers for identical payloads (%s)",
    (order) => {
      const correlator = createTurnCorrelator();
      const sharedMessages = [{ role: "user", content: "shared payload" }];
      const sharedHash = hashChatPayload({ messages: sharedMessages });

      correlator.recordHeaderToken("primary-tok");
      correlator.recordHeaderToken("summary-tok");
      correlator.beginPreparedTurn({ messages: sharedMessages });

      const calls =
        order === "summary-first"
          ? [
              { correlationToken: "summary-tok", payloadHash: sharedHash },
              { correlationToken: "primary-tok", payloadHash: sharedHash },
            ]
          : [
              { correlationToken: "primary-tok", payloadHash: sharedHash },
              { correlationToken: "summary-tok", payloadHash: sharedHash },
            ];
      calls.forEach((call) => {
        expect(correlator.correlate(call)).toMatchObject({
          kind: "reject-ambiguous",
        });
        expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
      });
    },
  );

  it.each(["summary-first", "primary-first"] as const)(
    "rejects both ambiguous pending headers for distinct unchanged payloads (%s) and retires on clear",
    (order) => {
      const correlator = createTurnCorrelator();
      const primaryMessages = [{ role: "user", content: "primary request" }];
      const primaryHash = hashChatPayload({ messages: primaryMessages });
      const summaryHash = hashChatPayload({
        messages: [{ role: "user", content: "concurrent summary" }],
      });

      correlator.recordHeaderToken("primary-tok");
      correlator.recordHeaderToken("summary-tok");
      correlator.beginPreparedTurn({ messages: primaryMessages });

      const calls =
        order === "summary-first"
          ? [
              { correlationToken: "summary-tok", payloadHash: summaryHash },
              { correlationToken: "primary-tok", payloadHash: primaryHash },
            ]
          : [
              { correlationToken: "primary-tok", payloadHash: primaryHash },
              { correlationToken: "summary-tok", payloadHash: summaryHash },
            ];
      calls.forEach((call) => {
        expect(correlator.correlate(call)).toMatchObject({
          kind: "reject-ambiguous",
        });
        expect(correlator.hasConfirmedPrimaryResponse()).toBe(false);
      });

      correlator.clear();
      _expectRetiredAndNextTurn({
        correlator,
        retiredToken: "summary-tok",
        retiredHash: summaryHash,
      });
    },
  );
});
