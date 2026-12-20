import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_WORKSPACE_ROOT,
} from "../../barePi/barePi.ts";
import {
  ATTEMPT_SCHEMA,
  CALIBRATION_LABELS,
  EXECUTION_SCHEMA,
  PINNED_PI_BIN_PATH,
  PINNED_VCC_ENTRY_PATH,
  RESOURCE_SCHEMA,
} from "../schemas.ts";
import type { Resource } from "../schemas.ts";
import { HEX_A, ISOLATED_TOKEN, makeResource, REPO_ROOT } from "./fixtures.ts";

/** Swaps `--theme` flags ahead of `--append-system-prompt` in a copy. */
function _reorderThemeBeforePrompt(base: Readonly<Resource>): Resource {
  const swapped = structuredClone(base);
  const promptIndex = swapped.childArgv.indexOf("--append-system-prompt");
  const themeIndex = swapped.childArgv.indexOf("--theme");
  const promptPair = swapped.childArgv.slice(promptIndex, promptIndex + 2);
  const themeGroup = swapped.childArgv.slice(themeIndex, themeIndex + 4);
  swapped.childArgv.splice(promptIndex, 6, ...themeGroup, ...promptPair);
  return swapped;
}

/** Swaps the first two extension arguments in `childArgv` in a copy. */
function _swapExtensionOrder(base: Readonly<Resource>): Resource {
  const swapped = structuredClone(base);
  const firstExt = swapped.childArgv[3];
  const secondExt = swapped.childArgv[5];
  if (firstExt !== undefined && secondExt !== undefined) {
    swapped.childArgv[3] = secondExt;
    swapped.childArgv[5] = firstExt;
  }
  return swapped;
}

/** Builds invalid resource candidates covering wildcards and mismatches. */
function _buildInvalidResourceCases(baseLegacy: Readonly<Resource>): unknown[] {
  const baseBare = makeResource();
  return [
    {
      ...baseBare,
      childArgv: [
        EVAL_NODE_PATH,
        `${EVAL_WORKSPACE_ROOT}/node_modules/.pnpm/pi/dist/bundle/cli.js`,
        ...baseBare.childArgv.slice(2),
      ],
    },
    {
      ...baseBare,
      wrapperArgv: [EVAL_NODE_PATH, `${EVAL_HOME_DIR}/arbitrary.ts`],
    },
    {
      ...baseLegacy,
      orderedResources: [
        {
          order: 1,
          kind: "extension",
          path: `${EVAL_HOME_DIR}/${ISOLATED_TOKEN}`,
          sha256: HEX_A,
        },
      ],
    },
    { ...baseBare, childArgv: [...baseBare.childArgv, "--offline"] },
    _reorderThemeBeforePrompt(baseLegacy),
    _swapExtensionOrder(baseLegacy),
    {
      ...makeResource({ arm: "bare-pi", calibrationLabel: "arm-final" }),
      wrapperArgv: baseLegacy.wrapperArgv,
    },
    {
      ...makeResource({
        arm: "bare-pi",
        calibrationLabel: "bare",
        directProbe: true,
      }),
      childArgv: baseLegacy.childArgv,
    },
    { ...baseBare, wrapperArgv: [...baseBare.wrapperArgv, "--print"] },
  ];
}

describe("evidence schemas and template allowlists", () => {
  it("matches pinned paths and accepts arm-final and calibration probes", async () => {
    const legacyManifest = JSON.parse(
      await readFile(
        join(REPO_ROOT, "birds", "magpie-legacy", "baseline.v1.json"),
        "utf8",
      ),
    ) as {
      common: { engine: { resolvedWorkspaceRelPath: string } };
      vcc: { resolvedWorkspaceRelPath: string };
    };
    expect(PINNED_PI_BIN_PATH).toBe(
      `${EVAL_WORKSPACE_ROOT}/${legacyManifest.common.engine.resolvedWorkspaceRelPath}`,
    );
    expect(PINNED_VCC_ENTRY_PATH).toBe(
      `${EVAL_WORKSPACE_ROOT}/${legacyManifest.vcc.resolvedWorkspaceRelPath}`,
    );
    expect(
      RESOURCE_SCHEMA.safeParse(
        makeResource({
          arm: "bare-pi",
          calibrationLabel: "arm-final",
          calibrationStep: 0,
        }),
      ).success,
    ).toBe(true);
    expect(
      RESOURCE_SCHEMA.safeParse(
        makeResource({
          arm: "magpie-legacy",
          calibrationLabel: "arm-final",
          calibrationStep: 8,
        }),
      ).success,
    ).toBe(true);
    const probeLabels = CALIBRATION_LABELS.filter((label) => {
      return label !== "arm-final";
    });
    probeLabels.forEach((label, step) => {
      const resource = makeResource({
        arm: label === "bare" ? "bare-pi" : "magpie-legacy",
        calibrationLabel: label,
        calibrationStep: step,
        directProbe: true,
      });
      expect(resource.wrapperArgv.length).toBeGreaterThanOrEqual(19);
      expect(RESOURCE_SCHEMA.safeParse(resource).success, label).toBe(true);
    });
  });

  it("rejects wildcards, .pi-isolated, reordered flags, and mismatches", () => {
    const baseLegacy = makeResource({
      arm: "magpie-legacy",
      calibrationLabel: "arm-final",
      calibrationStep: 8,
    });
    _buildInvalidResourceCases(baseLegacy).forEach((candidate, index) => {
      expect(
        RESOURCE_SCHEMA.safeParse(candidate).success,
        `invalid resource case ${index}`,
      ).toBe(false);
    });
  });

  it("N8: keeps evidence.v1.json Attempt and Execution inventories in sync", async () => {
    const manifest = JSON.parse(
      await readFile(
        join(REPO_ROOT, "evals", "magpie", "evidence.v1.json"),
        "utf8",
      ),
    ) as {
      recordSchemas: { Attempt: string[]; Execution: string[] };
    };
    expect(manifest.recordSchemas.Execution).toContain("lastObservedPhase");
    expect(manifest.recordSchemas.Attempt).toContain("reservedAtUtc");
    expect(new Set(manifest.recordSchemas.Execution)).toEqual(
      new Set(Object.keys(EXECUTION_SCHEMA.shape)),
    );
    expect(new Set(manifest.recordSchemas.Attempt)).toEqual(
      new Set(Object.keys(ATTEMPT_SCHEMA.shape)),
    );
  });
});
