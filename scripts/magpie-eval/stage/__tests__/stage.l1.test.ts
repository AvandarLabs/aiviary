import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSterileArmEnv } from "../../barePi/barePi.ts";
import { makeSiblingRuntimeDirFromOut } from "../../campaign/recovery.ts";
import {
  assertContainerIsolationProbeResult,
  assertObservedWrapperEnvMatches,
  buildContainerIsolationProbeScript,
  buildOuterL1ComposeOverrideYaml,
  buildRequiredL1IsolationProfiles,
  getScoredOuterHarborHostMountsFromOptions,
  runLiveIsolationAndEnvControls,
} from "../l1Controls.ts";
import {
  createMinimalWorkspaceArchive,
  createSyntheticStage,
  REPO_ROOT,
  runStageWithFixture,
} from "./stageTestHelpers.ts";

describe("stage L1 isolation, occupied destinations, and R1 profiles", () => {
  it("enforces L1 arm readability, sterile wrapper env, and relay-only reachability/denial checks", () => {
    const bareEnv = buildSterileArmEnv({ arm: "bare-pi" });
    const legacyEnv = buildSterileArmEnv({ arm: "magpie-legacy" });
    expect(() => {
      assertObservedWrapperEnvMatches({ arm: "bare-pi", observedEnv: bareEnv });
      assertObservedWrapperEnvMatches({
        arm: "magpie-legacy",
        observedEnv: legacyEnv,
      });
    }).not.toThrow();

    [
      "PYTHON_VERSION",
      "PYTHON_SHA256",
      "PYTHONPATH",
      "HOSTNAME",
      "PWD",
      "MAGPIE_WORKER_UID_GID",
    ].forEach((leakedKey) => {
      expect(() => {
        assertObservedWrapperEnvMatches({
          arm: "magpie-legacy",
          observedEnv: { ...legacyEnv, [leakedKey]: "leaked" },
        });
      }, `expected rejection for leaked ${leakedKey}`).toThrow(/env/i);
    });

    const probeScript = buildContainerIsolationProbeScript({
      otherHostPort: 41234,
      relayHostPort: 41235,
    });
    [
      "innerGrade",
      "fixtures",
      "127.0.0.1",
      "1.1.1.1",
      "host.docker.internal",
      "/api/pull",
    ].forEach((token) => {
      expect(probeScript).toContain(token);
    });

    const validProbe = {
      uid: 10001,
      gid: 10001,
      env: legacyEnv,
      missingAllowedPaths: [],
      forbiddenReadablePaths: [],
      testFilesFound: [],
      appWritable: true,
      workspaceWritable: false,
      binWritable: false,
      relayTagsStatus: 200,
      relayTagsModels: ["inkling-2-mini-128k:latest"],
      relayDisallowedRouteDenied: true,
      directOllamaDenied: true,
      internetDenied: true,
      otherHostPortDenied: true,
    };
    expect(() => {
      assertContainerIsolationProbeResult(validProbe, "magpie-legacy");
    }).not.toThrow();

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["wrong uid", { uid: 0 }],
      ["leaked env", { env: { ...legacyEnv, PYTHONPATH: "/app:" } }],
      [
        "readable grader",
        {
          forbiddenReadablePaths: [
            "/opt/m2/workspace/scripts/magpie-eval/innerGrade",
          ],
        },
      ],
      [
        "visible test file",
        {
          testFilesFound: [
            "/opt/m2/workspace/scripts/magpie-eval/fixtures/fixtures.test.ts",
          ],
        },
      ],
      ["unwritable /app", { appWritable: false }],
      ["writable workspace", { workspaceWritable: true }],
      ["writable bin", { binWritable: true }],
      ["relay unreachable", { relayTagsStatus: 0 }],
      ["unfiltered extra model", { relayTagsModels: ["other-model:latest"] }],
      ["disallowed route allowed", { relayDisallowedRouteDenied: false }],
      ["direct ollama reachable", { directOllamaDenied: false }],
      ["internet reachable", { internetDenied: false }],
      ["other host port reachable", { otherHostPortDenied: false }],
    ];
    invalidCases.forEach(([label, patch]) => {
      expect(() => {
        assertContainerIsolationProbeResult(
          { ...validProbe, ...patch },
          "magpie-legacy",
        );
      }, `expected failure for ${label}`).toThrow();
    });
  });

  it("rejects occupied campaign destinations on repeat stage before any mutation", async () => {
    const fixture = await createSyntheticStage("magpie-stage-occupied-");
    try {
      const cases: Array<{
        name: string;
        seed: (
          outPath: string,
        ) => Promise<{ watchFile: string; bytes: string }>;
      }> = [
        {
          name: "campaign-json",
          seed: async (outPath) => {
            await mkdir(outPath, { recursive: true, mode: 0o700 });
            const watchFile = join(outPath, "campaign.json");
            const bytes = '{"runId":"run-existing1"}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "resources-json",
          seed: async (outPath) => {
            await mkdir(outPath, { recursive: true, mode: 0o700 });
            const watchFile = join(outPath, "resources.json");
            const bytes = "[]\n";
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "attempts-jsonl",
          seed: async (outPath) => {
            await mkdir(outPath, { recursive: true, mode: 0o700 });
            const watchFile = join(outPath, "attempts.jsonl");
            const bytes = '{"attempt":1}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "pair-markers-json",
          seed: async (outPath) => {
            const runtimeDir = makeSiblingRuntimeDirFromOut(outPath);
            await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
            const watchFile = join(runtimeDir, "pair-markers.json");
            const bytes = '{"runId":"run-existing1"}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
        {
          name: "staged-sibling-cache",
          seed: async (outPath) => {
            const staged = join(
              makeSiblingRuntimeDirFromOut(outPath),
              "staged",
            );
            await mkdir(staged, { recursive: true, mode: 0o755 });
            const watchFile = join(staged, "cache-manifest.json");
            const bytes = '{"runId":"run-existing1","entries":{}}\n';
            await writeFile(watchFile, bytes, { mode: 0o600 });
            return { watchFile, bytes };
          },
        },
      ];

      for (const entry of cases) {
        const outPath = join(fixture.root, `occupied-${entry.name}`);
        const { watchFile, bytes } = await entry.seed(outPath);
        let dockerInspected = 0;
        let beforePersistCalls = 0;
        await expect(
          runStageWithFixture(fixture, {
            out: outPath,
            dockerInspector: {
              ...fixture.dockerInspector,
              getHostInfo: async () => {
                dockerInspected += 1;
                return fixture.dockerInspector.getHostInfo();
              },
            },
            prepareStagedCache: async () => {
              beforePersistCalls += 1;
            },
          }),
        ).rejects.toThrow(/occupied|existing/i);
        expect(dockerInspected).toBe(0);
        expect(beforePersistCalls).toBe(0);
        expect(await readFile(watchFile, "utf8")).toBe(bytes);
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("R1: covers inner Compose AND all three outer task image/mount profiles in live L1 isolation controls", async () => {
    const innerImageId = `sha256:${"1".repeat(64)}`;
    const outerTaskImages = {
      "constraints-scheduling": `sha256:${"2".repeat(64)}`,
      "log-summary-date-ranges": `sha256:${"3".repeat(64)}`,
      "multi-source-data-merger": `sha256:${"4".repeat(64)}`,
    } as const;
    const supervisorImageId = `sha256:${"5".repeat(64)}`;

    const profiles = buildRequiredL1IsolationProfiles({
      innerImageId,
      outerTaskImages,
    });
    expect(
      profiles.map((profile) => {
        return {
          id: profile.profileId,
          kind: profile.kind,
          isolation: profile.isolationProfile,
          image: profile.taskImageId,
          extraMounts: profile.extraMounts,
        };
      }),
    ).toEqual([
      {
        id: "inner",
        kind: "inner",
        isolation: "inner",
        image: innerImageId,
        extraMounts: ["/run/m2/relay", "/app"],
      },
      {
        id: "outer:constraints-scheduling",
        kind: "outer",
        isolation: "harbor-main",
        image: outerTaskImages["constraints-scheduling"],
        extraMounts: [],
      },
      {
        id: "outer:log-summary-date-ranges",
        kind: "outer",
        isolation: "harbor-main",
        image: outerTaskImages["log-summary-date-ranges"],
        extraMounts: [],
      },
      {
        id: "outer:multi-source-data-merger",
        kind: "outer",
        isolation: "harbor-main",
        image: outerTaskImages["multi-source-data-merger"],
        extraMounts: [],
      },
    ]);

    const scoredOuterMounts = await getScoredOuterHarborHostMountsFromOptions(
      join(REPO_ROOT, "evals", "magpie", "outer", "job.yaml"),
    );
    expect(scoredOuterMounts).toEqual([]);
    const outerOverride = buildOuterL1ComposeOverrideYaml(scoredOuterMounts);
    expect(outerOverride).toContain("sleep 180");
    expect(outerOverride).not.toContain("/logs/agent");
    expect(outerOverride).not.toContain("/logs/verifier");
    expect(outerOverride).not.toContain("/logs/artifacts");
    expect(outerOverride).not.toContain("volumes:");

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-l1-profiles-")),
    );
    try {
      const { inputsDir, archivePath } =
        await createMinimalWorkspaceArchive(tempRoot);
      const observedProfiles: Array<{
        profileId: string;
        hasWorkspace: boolean;
      }> = [];
      const passResult = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        innerImageId,
        outerTaskImages,
        supervisorImageId,
        repoRoot: REPO_ROOT,
        runProfileProbe: async (profile, context) => {
          observedProfiles.push({
            profileId: profile.profileId,
            hasWorkspace:
              context.stagedWsDir.length > 0 && context.relayPort > 0,
          });
        },
      });
      expect(passResult).toEqual({ ok: true });
      expect(
        observedProfiles.map((entry) => {
          return entry.profileId;
        }),
      ).toEqual([
        "inner",
        "outer:constraints-scheduling",
        "outer:log-summary-date-ranges",
        "outer:multi-source-data-merger",
      ]);
      expect(
        observedProfiles.every((entry) => {
          return entry.hasWorkspace;
        }),
      ).toBe(true);

      const failResult = await runLiveIsolationAndEnvControls({
        inputsDir,
        workspaceArchivePath: archivePath,
        innerImageId,
        outerTaskImages,
        supervisorImageId,
        repoRoot: REPO_ROOT,
        runProfileProbe: async (profile) => {
          if (profile.profileId === "outer:log-summary-date-ranges") {
            throw new Error("env leak in log-summary-date-ranges");
          }
        },
      });
      expect(failResult).toEqual({ ok: false, reason: "staging_failed" });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
