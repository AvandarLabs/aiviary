import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../evidence.ts";
import {
  expectRejectMessage,
  makeAttempt,
  makeCampaign,
  makeResource,
  makeSummary,
} from "./fixtures.ts";

describe("evidence persistence and round-trip validation", () => {
  it("round-trips complete, failed, and incomplete rows with 0700/0600 perms", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-ok-")),
    );
    const out = join(sandbox, "campaign-out");
    const inputs = join(sandbox, "inputs");
    await mkdir(inputs, { mode: 0o700 });
    try {
      const campaign = makeCampaign();
      const resources = [
        makeResource({
          arm: "bare-pi",
          calibrationLabel: "arm-final",
          calibrationStep: 0,
        }),
        makeResource({
          arm: "magpie-legacy",
          calibrationLabel: "arm-final",
          calibrationStep: 8,
        }),
      ];
      const attempts = [
        makeAttempt("complete"),
        makeAttempt("failed"),
        makeAttempt("incomplete"),
      ];
      await saveEvidence({ out, kind: "campaign", value: campaign, inputs });
      await saveEvidence({ out, kind: "resources", value: resources, inputs });
      for (const attempt of attempts) {
        await saveEvidence({ out, kind: "attempt", value: attempt, inputs });
      }
      await saveEvidence({
        out,
        kind: "summary",
        value: makeSummary(),
        inputs,
      });

      expect((await lstat(out)).mode & 0o777).toBe(0o700);
      for (const name of [
        "campaign.json",
        "resources.json",
        "attempts.jsonl",
        "summary.json",
      ]) {
        expect((await lstat(join(out, name))).mode & 0o777).toBe(0o600);
      }
      const rawCampaign = await readFile(join(out, "campaign.json"), "utf8");
      expect(rawCampaign).not.toContain(sandbox);
      expect(rawCampaign).not.toContain(homedir());
      expect(await readEvidence(out)).toEqual({
        campaign,
        resources,
        attempts,
      });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects tampered files on read without echoing secrets", async () => {
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-ev-tamper-")),
    );
    const out = join(sandbox, "campaign-out");
    try {
      const complete = makeAttempt("complete");
      await saveEvidence({ out, kind: "campaign", value: makeCampaign() });
      const tamperSecret = "tamper-secret-xyz";
      await writeFile(
        join(out, "attempts.jsonl"),
        `${JSON.stringify({ ...complete, extra: tamperSecret })}\n`,
        { mode: 0o600 },
      );
      const readErr = await expectRejectMessage(readEvidence(out));
      expect(readErr).not.toContain(tamperSecret);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
