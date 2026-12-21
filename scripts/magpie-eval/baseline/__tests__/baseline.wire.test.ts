import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertWire,
  extractWireFingerprint,
  verifyBaseline,
} from "../baseline.ts";
import {
  captureArmWire,
  createWorkspaceCopy,
  normalizeParityArgv,
  REPO_ROOT,
  SEALED_MANIFEST_PATHS,
  toCanonicalRequest,
  withFileMutation,
} from "./baselineTestHelpers.ts";
import type { ChatRequest } from "./baselineTestHelpers.ts";

/** Builds semantic request mutations that must all fail `assertWire`. */
function _buildSemanticMutations(base: Readonly<ChatRequest>): ChatRequest[] {
  const clone = (): ChatRequest => {
    return structuredClone(base);
  };
  const reversedTools = clone();
  reversedTools.tools.reverse();
  const changedDesc = clone();
  const firstTool = changedDesc.tools[0];
  if (firstTool !== undefined) {
    firstTool.function.description = `${firstTool.function.description} extra`;
  }
  const poppedTool = clone();
  poppedTool.tools.pop();
  const withTemp = clone();
  withTemp["temperature"] = 0;
  const wrongModel = clone();
  wrongModel.model = "other-model";
  const extraTag = clone();
  const extraSys = extraTag.messages[0];
  if (extraSys !== undefined && typeof extraSys.content === "string") {
    extraSys.content = `${extraSys.content}\n<extra>drift</extra>`;
  }
  const editedPrompt = clone();
  const editedSys = editedPrompt.messages[0];
  if (editedSys !== undefined && typeof editedSys.content === "string") {
    editedSys.content = editedSys.content.replace(
      "Magpie is an offline",
      "Magpie is an online",
    );
  }
  const extraSystemMsg = clone();
  extraSystemMsg.messages.push({ role: "system", content: "injected" });
  return [
    reversedTools,
    changedDesc,
    poppedTool,
    withTemp,
    wrongModel,
    extraTag,
    editedPrompt,
    extraSystemMsg,
  ];
}

/**
 * Asserts D26 parity: `magpie-legacy` keeps the standalone vendor loop
 * extension flag+path pair once, while current `magpie` omits only that pair.
 */
function _assertCurrentOmitsOnlyLegacyLoopExtension(
  options: Readonly<{
    currentArgv: readonly string[];
    legacyArgv: readonly string[];
  }>,
): void {
  const vendorLoopPath = join(
    REPO_ROOT,
    "birds",
    "<bird>",
    "vendor",
    "repetition-loop-abort.ts",
  );
  const legacyLoopIndices = options.legacyArgv.flatMap((argument, index) => {
    return argument === vendorLoopPath ? [index] : [];
  });
  expect(legacyLoopIndices).toHaveLength(1);
  const loopPathIndex = legacyLoopIndices[0] ?? -1;
  expect(loopPathIndex).toBeGreaterThan(0);
  expect(options.legacyArgv[loopPathIndex - 1]).toBe("--extension");
  expect(options.currentArgv).not.toContain(vendorLoopPath);

  const legacyWithoutLoopPair = options.legacyArgv.filter(
    (_argument, index) => {
      return index !== loopPathIndex - 1 && index !== loopPathIndex;
    },
  );
  expect(options.currentArgv).toEqual(legacyWithoutLoopPair);
}

describe("baseline wire goldens, parity, and sealed artifact hygiene", () => {
  let workspace = "";
  let probeRoot = "";
  let cwd = "";

  beforeAll(async () => {
    workspace = await createWorkspaceCopy();
    probeRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-wire-parity-")),
    );
    cwd = join(probeRoot, "app");
    await mkdir(cwd, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    if (workspace !== "") {
      await rm(workspace, { recursive: true, force: true });
    }
    if (probeRoot !== "") {
      await rm(probeRoot, { recursive: true, force: true });
    }
  });

  it("verifies wire goldens and rejects semantic wire mutations", async () => {
    const bareCapture = await captureArmWire({
      label: "bare-pi",
      cwd,
      home: join(probeRoot, "home-bare"),
      repoRoot: REPO_ROOT,
    });
    const legacyCapture = await captureArmWire({
      label: "magpie-legacy",
      cwd,
      home: join(probeRoot, "home-legacy"),
      repoRoot: REPO_ROOT,
    });
    expect(() => {
      assertWire({
        arm: "bare-pi",
        request: bareCapture.request,
        packageDir: bareCapture.packageDir,
        cwd,
        root: REPO_ROOT,
      });
      assertWire({
        arm: "magpie-legacy",
        request: legacyCapture.request,
        packageDir: legacyCapture.packageDir,
        cwd,
        root: REPO_ROOT,
      });
    }).not.toThrow();

    const canonicalLegacy = toCanonicalRequest({
      request: legacyCapture.request,
      packageDir: legacyCapture.packageDir,
      cwd,
    });
    expect(() => {
      assertWire({ arm: "magpie-legacy", request: canonicalLegacy });
    }).not.toThrow();
    expect(() => {
      assertWire({ arm: "magpie-legacy", request: legacyCapture.request });
    }).toThrow();

    const mutations = _buildSemanticMutations(canonicalLegacy);
    const legacyManifestPath = join(
      workspace,
      "birds",
      "magpie-legacy",
      "baseline.v1.json",
    );
    await withFileMutation(
      legacyManifestPath,
      (buf) => {
        const parsed = JSON.parse(buf.toString("utf8")) as {
          ownedInputs: Record<string, string>;
        };
        parsed.ownedInputs["birds/magpie-legacy/SYSTEM.md"] = "0".repeat(64);
        return Buffer.from(`${JSON.stringify(parsed, undefined, 2)}\n`);
      },
      async () => {
        mutations.forEach((changed) => {
          expect(() => {
            assertWire({
              arm: "magpie-legacy",
              request: changed,
              root: workspace,
            });
          }).toThrow();
        });
      },
    );
  }, 120_000);

  it("preserves current/legacy parity and legacy independence", async () => {
    const verified = await verifyBaseline(REPO_ROOT);
    const legacyCapture = await captureArmWire({
      label: "magpie-legacy",
      cwd,
      home: join(probeRoot, "home-legacy-parity"),
      repoRoot: REPO_ROOT,
    });
    const currentCapture = await captureArmWire({
      label: "magpie",
      cwd,
      home: join(probeRoot, "home-current-parity"),
      repoRoot: REPO_ROOT,
    });
    const legacyFp = extractWireFingerprint({
      arm: "magpie-legacy",
      request: legacyCapture.request,
      packageDir: legacyCapture.packageDir,
      cwd,
    });
    const currentFp = extractWireFingerprint({
      arm: "magpie-legacy",
      request: currentCapture.request,
      packageDir: currentCapture.packageDir,
      cwd,
    });
    expect(currentFp).toEqual(legacyFp);
    _assertCurrentOmitsOnlyLegacyLoopExtension({
      currentArgv: normalizeParityArgv({
        argv: currentCapture.childArgv,
        home: join(probeRoot, "home-current-parity"),
        birdName: "magpie",
      }),
      legacyArgv: normalizeParityArgv({
        argv: legacyCapture.childArgv,
        home: join(probeRoot, "home-legacy-parity"),
        birdName: "magpie-legacy",
      }),
    });

    const frozen = structuredClone(legacyFp);
    await writeFile(
      join(workspace, "birds", "magpie", "SYSTEM.md"),
      "# Evolved Magpie\n\nCompletely different current prompt.\n",
      "utf8",
    );
    const rootPkgPath = join(workspace, "package.json");
    const rootPkg = JSON.parse(await readFile(rootPkgPath, "utf8")) as {
      scripts: Record<string, string>;
    };
    rootPkg.scripts["magpie-eval"] = "node scripts/magpie-eval/main.ts";
    await writeFile(rootPkgPath, `${JSON.stringify(rootPkg, undefined, 2)}\n`);
    await mkdir(join(workspace, "scripts", "magpie-eval", "cli"), {
      recursive: true,
    });
    await writeFile(
      join(workspace, "scripts", "magpie-eval", "cli", "cli.ts"),
      "export const cli = true;\n",
    );

    expect(await verifyBaseline(workspace)).toEqual(verified);
    const afterLegacyCapture = await captureArmWire({
      label: "magpie-legacy",
      cwd,
      home: join(probeRoot, "home-legacy-after"),
      repoRoot: workspace,
    });
    const afterLegacy = extractWireFingerprint({
      arm: "magpie-legacy",
      request: afterLegacyCapture.request,
      packageDir: afterLegacyCapture.packageDir,
      cwd,
    });
    expect(afterLegacy).toEqual(frozen);
  }, 120_000);

  it("stores only hashes and byte counts with no personal paths", async () => {
    const contents = await Promise.all(
      SEALED_MANIFEST_PATHS.map(async (relPath) => {
        return {
          relPath,
          text: await readFile(join(REPO_ROOT, relPath), "utf8"),
        };
      }),
    );
    contents.forEach(({ relPath, text }) => {
      expect(text, relPath).not.toContain("/Users/");
      expect(text, relPath).not.toContain(REPO_ROOT);
      expect(text, relPath).not.toContain("You are a coding assistant");
      expect(text, relPath).not.toContain(
        "offline local-model coding agent. Use only",
      );
      expect(text, relPath).not.toContain("Read file contents");
    });
    const goldenFiles = await readdir(
      join(REPO_ROOT, "evals", "magpie", "goldens"),
    );
    expect(goldenFiles.sort()).toEqual([
      "bare-pi.v1.json",
      "magpie-legacy.v1.json",
    ]);
  });
});
