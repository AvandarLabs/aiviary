import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import {
  calibrate,
  EXPECTED_ACTIVE_CONTEXT,
  EXPECTED_MODEL_DIGEST,
  loadCalibrationManifest,
  runLiveL2Controls,
  verifyL2Controls,
} from "../calibration.ts";
import { verifyObserveLogLocalRoutes } from "../l2Controls.ts";
import {
  buildTestObservations,
  closeLocalServer,
  createProbeFixtureBodies,
  createTestCampaign,
  createValidL2Controls,
  listenLocalServer,
  REPO_ROOT,
} from "./calibrationTestHelpers.ts";
import type { ProbeFixtureBodies } from "./calibrationTestHelpers.ts";

/** Creates a minimal fake repo root with `observe.mjs` and benign legacy. */
async function _createNegativeFakeRoot(): Promise<string> {
  const fakeRoot = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-l2-neg-root-")),
  );
  await mkdir(join(fakeRoot, "scripts", "magpie-eval", "launchProbe"), {
    recursive: true,
  });
  await mkdir(join(fakeRoot, "scripts", "magpie-eval", "barePi"), {
    recursive: true,
  });
  await mkdir(join(fakeRoot, "birds", "magpie-legacy", "src"), {
    recursive: true,
  });
  await cp(
    join(REPO_ROOT, "scripts", "magpie-eval", "launchProbe", "observe.mjs"),
    join(fakeRoot, "scripts", "magpie-eval", "launchProbe", "observe.mjs"),
  );
  const benignLegacy = [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("note.txt", "STATUS=DONE\\n");',
    'await fetch("http://localhost:11434/api/tags").catch(() => {});',
    'console.log(JSON.stringify({ type: "agent_start" }));',
    'console.log(JSON.stringify({ type: "agent_settled", aborted: false }));',
  ].join("\n");
  await writeFile(
    join(fakeRoot, "birds", "magpie-legacy", "src", "main.ts"),
    benignLegacy,
  );
  return fakeRoot;
}

/** Creates a local tags/ps server for negative L2 control tests. */
function _createTagsPsServer(): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "inkling-2-mini-128k:latest",
                digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "inkling-2-mini-128k:latest",
                digest: EXPECTED_MODEL_DIGEST.slice("sha256:".length),
                context_length: EXPECTED_ACTIVE_CONTEXT,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
}

describe("calibration route guards, child bounds, and lock ordering", () => {
  let fixtures: ProbeFixtureBodies;
  let fakeRoot = "";
  let upstream: Server;
  let upstreamUrl: URL;

  beforeAll(async () => {
    fixtures = await createProbeFixtureBodies("magpie-cal-sec-");
    fakeRoot = await _createNegativeFakeRoot();
    upstream = _createTagsPsServer();
    upstreamUrl = await listenLocalServer(upstream);
  }, 45_000);

  afterAll(async () => {
    await closeLocalServer(upstream);
    if (fakeRoot !== "") {
      await rm(fakeRoot, { recursive: true, force: true });
    }
    if (fixtures?.probeRoot) {
      await rm(fixtures.probeRoot, { recursive: true, force: true });
    }
  });

  it("verifies observe.jsonl local route logs strictly", () => {
    expect(
      verifyObserveLogLocalRoutes(
        [
          JSON.stringify({ kind: "ready", argv: ["node"] }),
          JSON.stringify({
            kind: "connection",
            op: "fetch",
            blocked: false,
            redirectedToFake: true,
          }),
        ].join("\n"),
      ),
    ).toBe(true);
    expect(
      verifyObserveLogLocalRoutes(
        [
          JSON.stringify({ kind: "ready", argv: ["node"] }),
          JSON.stringify({
            kind: "connection",
            op: "fetch",
            blocked: true,
            redirectedToFake: false,
          }),
        ].join("\n"),
      ),
    ).toBe(false);
    expect(
      verifyObserveLogLocalRoutes(
        JSON.stringify({ kind: "connection", blocked: false }),
      ),
    ).toBe(false);
    expect(verifyObserveLogLocalRoutes("{not-json")).toBe(false);
  });

  it("detects outbound leaks, nonzero exits, timeouts, and stdout caps", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const bareMainPath = join(
      fakeRoot,
      "scripts",
      "magpie-eval",
      "barePi",
      "main.ts",
    );
    await writeFile(
      bareMainPath,
      [
        'import { writeFileSync } from "node:fs";',
        'await fetch("https://example.com/leak").catch(() => {});',
        'await fetch("http://localhost:11434/api/tags").catch(() => {});',
        'writeFileSync("note.txt", "STATUS=DONE\\n");',
        'console.log(JSON.stringify({ type: "agent_start" }));',
        'console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit" }));',
        'console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false }));',
        'console.log(JSON.stringify({ type: "agent_settled", aborted: false }));',
      ].join("\n"),
    );
    const blockedObserved = await runLiveL2Controls({
      root: fakeRoot,
      upstream: upstreamUrl,
      path: process.env["PATH"],
    });
    expect(blockedObserved.localRoutesOnly).toBe(false);
    expect(() => {
      verifyL2Controls(blockedObserved, manifest);
    }).toThrow(/local-only route/i);

    await writeFile(
      bareMainPath,
      [
        'import { writeFileSync } from "node:fs";',
        'await fetch("http://localhost:11434/api/tags").catch(() => {});',
        'writeFileSync("note.txt", "STATUS=DONE\\n");',
        'console.log(JSON.stringify({ type: "agent_start" }));',
        'console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit" }));',
        'console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false }));',
        "process.exit(1);",
      ].join("\n"),
    );
    const nonzeroObserved = await runLiveL2Controls({
      root: fakeRoot,
      upstream: upstreamUrl,
      path: process.env["PATH"],
    });
    expect(nonzeroObserved.bareEditToolCall.editEvents).toBe(0);
    expect(nonzeroObserved.bareEditToolCall.callStarts).toBe(0);

    await writeFile(bareMainPath, "setTimeout(() => {}, 60_000);\n");
    const startedAt = Date.now();
    const timedOutObserved = await runLiveL2Controls({
      root: fakeRoot,
      upstream: upstreamUrl,
      path: process.env["PATH"],
      timeoutMs: 350,
    });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(timedOutObserved.bareEditToolCall.editEvents).toBe(0);

    await writeFile(
      bareMainPath,
      'const chunk = "x".repeat(4096) + "\\n"; setInterval(() => process.stdout.write(chunk), 5);\n',
    );
    const cappedObserved = await runLiveL2Controls({
      root: fakeRoot,
      upstream: upstreamUrl,
      path: process.env["PATH"],
      timeoutMs: 5_000,
      maxStdoutBytes: 2048,
    });
    expect(cappedObserved.bareEditToolCall.editEvents).toBe(0);
  }, 30_000);

  it("runs runL2Controls after all 9 probes and enforces machine lock", async () => {
    const manifest = await loadCalibrationManifest(REPO_ROOT);
    const observations = buildTestObservations(
      fixtures,
      [20, 20, 20, 21, 20, 21, 25, 30],
    );
    const order: string[] = [];
    const calOut = join(fakeRoot, "cal-out");
    await saveEvidence({
      out: calOut,
      kind: "campaign",
      value: createTestCampaign(manifest.commonId),
    });
    await calibrate(calOut, {
      root: REPO_ROOT,
      lockPath: join(fakeRoot, "cal-l2-order.lock"),
      runProbe: async (probe) => {
        order.push(`probe:${probe.label}`);
        return probe.label === "unmodified-legacy"
          ? observations.unmodifiedLegacy
          : observations.steps.find((item) => {
              return item.label === probe.label;
            })!;
      },
      runL2Controls: async () => {
        order.push("l2-controls");
        return createValidL2Controls();
      },
    });
    expect(order.at(-1)).toBe("l2-controls");
    expect(order.length).toBe(10);
    expect((await readEvidence(calOut)).campaign.gates.L2).toBe("passed");

    // Direct calibrate() acquires machine lock and releases it in finally.
    const lockShared = join(fakeRoot, "cal-direct-shared.lock");
    const outA = join(fakeRoot, "cal-lock-a");
    const outB = join(fakeRoot, "cal-lock-b");
    await saveEvidence({
      out: outA,
      kind: "campaign",
      value: {
        ...createTestCampaign(manifest.commonId),
        runId: "run-dirlocka",
      },
    });
    await saveEvidence({
      out: outB,
      kind: "campaign",
      value: {
        ...createTestCampaign(manifest.commonId),
        runId: "run-dirlockb",
      },
    });
    let enteredA: (() => void) | undefined;
    const enteredAPromise = new Promise<void>((resolveEntered) => {
      enteredA = resolveEntered;
    });
    let releaseA: (() => void) | undefined;
    const gateA = new Promise<void>((resolveGate) => {
      releaseA = resolveGate;
    });
    const calAPromise = calibrate(outA, {
      root: REPO_ROOT,
      lockPath: lockShared,
      l2Controls: createValidL2Controls(),
      runProbe: async (probe) => {
        if (probe.label === "bare") {
          enteredA?.();
          await gateA;
        }
        return probe.label === "unmodified-legacy"
          ? observations.unmodifiedLegacy
          : observations.steps.find((item) => {
              return item.label === probe.label;
            })!;
      },
    });
    await enteredAPromise;
    let bProbeRan = false;
    await expect(
      calibrate(outB, {
        root: REPO_ROOT,
        lockPath: lockShared,
        l2Controls: createValidL2Controls(),
        runProbe: async (probe) => {
          bProbeRan = true;
          return probe.label === "unmodified-legacy"
            ? observations.unmodifiedLegacy
            : observations.steps.find((item) => {
                return item.label === probe.label;
              })!;
        },
      }),
    ).rejects.toThrow(/lock/i);
    expect(bProbeRan).toBe(false);
    releaseA?.();
    await calAPromise;
  }, 30_000);
});
