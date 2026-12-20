import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVAL_NODE_PATH } from "../../barePi/barePi.ts";
import { assertNoLeakedBytes, saveEvidence } from "../evidence.ts";
import {
  expectRejectMessage,
  ISOLATED_TOKEN,
  makeAttempt,
  makeCampaign,
  makeResource,
  makeSummary,
} from "./fixtures.ts";

const SECRETS = [
  "sk-live-secret999xyz",
  "prefix /Users/alice/private/key.pem",
  "Authorization: Bearer topsecret88",
  "my-secret-value-777",
  "Sure! Here is the assistant reply.",
  "Repair src/filter.js raw prompt text",
  "secret_nested_key_42",
  "ghs_1234567890abcdef",
  "github_pat_11abcdef0123456789",
  ISOLATED_TOKEN,
  "x".repeat(200),
] as const;

type LeakCase = { kind: string; value: unknown; secret: string };

/** Builds campaign leak rejection cases. */
function _buildCampaignLeakCases(): LeakCase[] {
  return [
    {
      kind: "campaign",
      value: { ...makeCampaign(), runId: SECRETS[0] },
      secret: SECRETS[0],
    },
    {
      kind: "campaign",
      value: { ...makeCampaign(), machineClass: SECRETS[1] },
      secret: SECRETS[1],
    },
    {
      kind: "campaign",
      value: { ...makeCampaign(), runId: `run-${SECRETS[7]}` },
      secret: SECRETS[7],
    },
    {
      kind: "campaign",
      value: { ...makeCampaign(), runId: SECRETS[10] },
      secret: SECRETS[10],
    },
    {
      kind: "campaign",
      value: { ...makeCampaign(), runId: "run-secretkey1234" },
      secret: "secretkey1234",
    },
  ];
}

/** Builds resource leak rejection cases. */
function _buildResourceLeakCases(): LeakCase[] {
  const res = makeResource();
  return [
    {
      kind: "resources",
      value: [{ ...res, wrapperArgv: [EVAL_NODE_PATH, SECRETS[2]] }],
      secret: SECRETS[2],
    },
    {
      kind: "resources",
      value: [
        {
          ...res,
          controlledEnv: {
            ...res.controlledEnv,
            HOME: `/run/m2/home/${SECRETS[9]}`,
          },
        },
      ],
      secret: SECRETS[9],
    },
  ];
}

/** Builds attempt leak rejection cases. */
function _buildAttemptLeakCases(): LeakCase[] {
  const attempt = makeAttempt("complete");
  return [
    {
      kind: "attempt",
      value: {
        ...attempt,
        grade: { ...attempt.grade, reasonCodes: [SECRETS[4]] },
      },
      secret: SECRETS[4],
    },
    {
      kind: "attempt",
      value: { ...attempt, campaignId: SECRETS[5] },
      secret: SECRETS[5],
    },
    {
      kind: "attempt",
      value: {
        ...attempt,
        grade: { ...attempt.grade, nativeRunId: `smevals-${SECRETS[8]}` },
      },
      secret: SECRETS[8],
    },
    {
      kind: "attempt",
      value: {
        ...attempt,
        execution: { ...attempt.execution, [SECRETS[6]]: "oops" },
      },
      secret: SECRETS[6],
    },
  ];
}

/** Builds summary and unknown-kind leak rejection cases. */
function _buildSummaryLeakCases(): LeakCase[] {
  return [
    {
      kind: "summary",
      value: { ...makeSummary(), runId: "run-secretkey5678" },
      secret: "secretkey5678",
    },
    {
      kind: "summary",
      value: { ...makeSummary(), runId: SECRETS[1] },
      secret: SECRETS[1],
    },
    {
      kind: "summary",
      value: { ...makeSummary(), runId: SECRETS[8] },
      secret: SECRETS[8],
    },
    {
      kind: "summary",
      value: { ...makeSummary(), runId: SECRETS[9] },
      secret: SECRETS[9],
    },
    {
      kind: "summary",
      value: { ...makeSummary(), runId: SECRETS[10] },
      secret: SECRETS[10],
    },
    {
      kind: "summary",
      value: { ...makeSummary(), [SECRETS[6]]: true },
      secret: SECRETS[6],
    },
    { kind: "unknown-kind", value: { raw: SECRETS[3] }, secret: SECRETS[3] },
  ];
}

describe("sanitized evidence leak rejection", () => {
  it("rejects leaks before persistence without echoing secrets", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-leak-")),
    );
    const out = join(sandbox, "campaign");
    await mkdir(out, { mode: 0o700 });
    try {
      const cases = [
        ..._buildCampaignLeakCases(),
        ..._buildResourceLeakCases(),
        ..._buildAttemptLeakCases(),
        ..._buildSummaryLeakCases(),
      ];
      for (const testCase of cases) {
        const diagnostics = await expectRejectMessage(
          saveEvidence({ out, kind: testCase.kind, value: testCase.value }),
        );
        expect(diagnostics).not.toContain(testCase.secret);
      }
      expect(await readdir(out)).toEqual([]);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("scans embedded host paths, tokens, and isolated config dirs", () => {
    const embeddedLeaks = [
      "note /Users/alice/repo",
      "dir=/home/bob/work",
      "tmp=/private/tmp/leak",
      "var=/private/var/folders/xx/yy",
      "path=/tmp/leak.txt",
      "win C:\\Users\\alice\\key",
      "unc \\\\fileserver\\share\\a",
      "uri file:///etc/passwd",
      "token ghs_1234567890abcdef",
      "pat github_pat_11abcdef0123456789",
      "refresh ghr_abcdef123456",
      `leaked ${ISOLATED_TOKEN} component`,
    ];
    embeddedLeaks.forEach((payload) => {
      const doc = { field: payload };
      let message = "";
      try {
        assertNoLeakedBytes(doc, JSON.stringify(doc), { label: "scan" });
      } catch (error: unknown) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(payload);
    });
  });
});
