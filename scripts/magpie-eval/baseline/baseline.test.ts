import { execFile } from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../barePi/barePi.ts";
import { probeLaunch } from "../launchProbe/launchProbe.ts";
import {
  assertWire,
  canonicalizeJson,
  extractWireFingerprint,
  sha256Hex,
  verifyBaseline,
} from "./baseline.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

const SEALED_MANIFEST_PATHS = [
  "birds/magpie-legacy/baseline.v1.json",
  "evals/magpie/bare-pi.v1.json",
  "evals/magpie/comparison.v1.json",
  "evals/magpie/goldens/bare-pi.v1.json",
  "evals/magpie/goldens/magpie-legacy.v1.json",
] as const;

type ChatRequest = {
  model: string;
  stream: boolean;
  stream_options: { include_usage: boolean };
  store: boolean;
  max_tokens: number;
  messages: Array<{ role: string; content: unknown }>;
  tools: Array<{
    type: string;
    function: { name: string; description: string; parameters: unknown };
  }>;
  [key: string]: unknown;
};

/** Clones a directory using APFS copy-on-write on macOS or recursive copy. */
async function _cloneDir(source: string, destination: string): Promise<void> {
  if (process.platform === "darwin") {
    await execFileAsync("/bin/cp", ["-cR", source, destination]);
    return;
  }
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
  });
}

/** Creates an isolated workspace copy with real internal paths for mutation tests. */
async function _createWorkspaceCopy(): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), "magpie-baseline-test-"));
  const root = await realpath(raw);
  await Promise.all([
    cp(join(REPO_ROOT, "package.json"), join(root, "package.json")),
    cp(join(REPO_ROOT, "pnpm-lock.yaml"), join(root, "pnpm-lock.yaml")),
    cp(
      join(REPO_ROOT, "pnpm-workspace.yaml"),
      join(root, "pnpm-workspace.yaml"),
    ),
    _cloneDir(join(REPO_ROOT, "packages"), join(root, "packages")),
    _cloneDir(join(REPO_ROOT, "birds"), join(root, "birds")),
    _cloneDir(join(REPO_ROOT, "evals"), join(root, "evals")),
    mkdir(join(root, "scripts", "magpie-eval"), { recursive: true }).then(
      () => {
        return _cloneDir(
          join(REPO_ROOT, "scripts", "magpie-eval", "barePi"),
          join(root, "scripts", "magpie-eval", "barePi"),
        );
      },
    ),
    _cloneDir(join(REPO_ROOT, "node_modules"), join(root, "node_modules")),
  ]);
  return root;
}

/** Runs one isolated arm via `probeLaunch` and returns its first chat request. */
async function _captureArmWire(options: {
  label: "bare-pi" | "magpie-legacy" | "magpie";
  cwd: string;
  home: string;
  repoRoot: string;
}): Promise<{
  request: ChatRequest;
  childArgv: string[];
  packageDir: string;
}> {
  const { label, cwd, home, repoRoot } = options;
  const entry =
    label === "bare-pi"
      ? join(repoRoot, "scripts", "magpie-eval", "barePi", "main.ts")
      : join(repoRoot, "birds", label, "src", "main.ts");
  const args = label === "bare-pi" ? [] : ["--mode", "json", "--print"];
  const baseEnv =
    label === "magpie"
      ? {
          ...buildSterileArmEnv({ arm: "bare-pi", home: EVAL_HOME_DIR }),
          MAGPIE_HOME: home,
        }
      : buildSterileArmEnv({ arm: label, home });
  const env = { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] };
  const probe = await probeLaunch({
    entry,
    args,
    cwd,
    env,
    input: "Reply with OK.",
    birdHome: home,
    home,
    fakeOllama: true,
  });
  expect(probe.exitCode, `stderr for ${label}: ${probe.stderr}`).toBe(0);
  const chat = probe.requests.find((req) => {
    return req.method === "POST" && req.url === "/v1/chat/completions";
  });
  expect(chat).toBeDefined();
  const packageDir = probe.childEnv["PI_PACKAGE_DIR"];
  expect(packageDir).toBe(join(home, "launch", "package"));
  return {
    request: structuredClone(chat?.body) as ChatRequest,
    childArgv: probe.childArgv,
    packageDir: packageDir ?? "",
  };
}

/** Replaces a file with `content`, runs `fn`, then restores original bytes. */
async function _withFileMutation(
  filePath: string,
  mutate: (original: Buffer) => Buffer,
  check: () => Promise<void>,
): Promise<void> {
  const original = await readFile(filePath);
  const stats = await lstat(filePath);
  await unlink(filePath);
  await writeFile(filePath, mutate(original), { mode: stats.mode & 0o777 });
  try {
    await check();
  } finally {
    await unlink(filePath);
    await writeFile(filePath, original, { mode: stats.mode & 0o777 });
  }
}

/** Rewrites canonical container paths in a captured system prompt. */
function _toCanonicalRequest(options: {
  request: ChatRequest;
  packageDir: string;
  cwd: string;
}): ChatRequest {
  const cloned = structuredClone(options.request);
  const first = cloned.messages[0];
  if (first !== undefined && typeof first.content === "string") {
    first.content = first.content
      .replaceAll(options.packageDir, CANONICAL_PACKAGE_DIR)
      .replaceAll(options.cwd, EVAL_CWD);
  }
  return cloned;
}

/** Normalizes current vs legacy child argv for initial parity comparison. */
function _normalizeParityArgv(options: {
  argv: readonly string[];
  home: string;
  birdName: "magpie" | "magpie-legacy";
}): string[] {
  const { argv, home, birdName } = options;
  return argv.map((arg, index) => {
    if (index === 0) {
      return "<node>";
    }
    return arg
      .replaceAll(home, "<home>")
      .replaceAll(`/birds/${birdName}/`, "/birds/<bird>/")
      .replaceAll(`/${birdName}.json`, "/<bird>.json")
      .replace(new RegExp(`^${birdName}$`), "<bird>");
  });
}

describe("baseline manifests and wire goldens", () => {
  it("rejects source, order, dependency and semantic drift independently", async () => {
    const verified = await verifyBaseline(REPO_ROOT);
    expect(verified.bareId).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.legacyId).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.commonId).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.bareId).not.toBe(verified.legacyId);

    const workspace = await _createWorkspaceCopy();
    const probeRoot = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-wire-parity-")),
    );
    const cwd = join(probeRoot, "app");
    await mkdir(cwd, { recursive: true });
    try {
      const bareCopy = await verifyBaseline(workspace);
      expect(bareCopy).toEqual(verified);

      // 1. Source drift: legacy addendum, bare wrapper, core closure, extra file, symlink.
      await _withFileMutation(
        join(workspace, "birds", "magpie-legacy", "SYSTEM.md"),
        (buf) => {
          return Buffer.from(`${buf.toString("utf8")}\n`);
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );
      await _withFileMutation(
        join(workspace, "scripts", "magpie-eval", "barePi", "barePi.ts"),
        (buf) => {
          return Buffer.from(`${buf.toString("utf8")}\n// drift\n`);
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );
      await _withFileMutation(
        join(
          workspace,
          "packages",
          "core",
          "src",
          "isolatedPi",
          "isolatedPi.ts",
        ),
        (buf) => {
          return Buffer.from(`${buf.toString("utf8")}\n// drift\n`);
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );

      const extraLegacyFile = join(
        workspace,
        "birds",
        "magpie-legacy",
        "src",
        "unexpected.ts",
      );
      await writeFile(extraLegacyFile, "export const x = 1;\n", "utf8");
      try {
        await expect(verifyBaseline(workspace)).rejects.toThrow();
      } finally {
        await unlink(extraLegacyFile);
      }

      const symlinkLegacyFile = join(
        workspace,
        "birds",
        "magpie-legacy",
        "src",
        "sneaky-link.ts",
      );
      await symlink(
        join(workspace, "birds", "magpie-legacy", "src", "brand.ts"),
        symlinkLegacyFile,
      );
      try {
        await expect(verifyBaseline(workspace)).rejects.toThrow();
      } finally {
        await unlink(symlinkLegacyFile);
      }

      // 2. Order drift in legacy manifest (even if manifest ID is recomputed).
      const legacyManifestPath = join(
        workspace,
        "birds",
        "magpie-legacy",
        "baseline.v1.json",
      );
      await _withFileMutation(
        legacyManifestPath,
        (buf) => {
          const parsed = JSON.parse(buf.toString("utf8")) as {
            id: string;
            orderedExtensions: string[];
          };
          const [first, second, ...rest] = parsed.orderedExtensions;
          parsed.orderedExtensions = [second ?? "", first ?? "", ...rest];
          const { id: _ignored, ...body } = parsed;
          parsed.id = sha256Hex(canonicalizeJson(body));
          return Buffer.from(`${JSON.stringify(parsed, undefined, 2)}\n`);
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );

      // 3. Dependency drift: installed package bytes, lockfile SRI, package.json, VCC entry.
      const zodPkgPath = await realpath(
        join(
          workspace,
          "packages",
          "core",
          "node_modules",
          "zod",
          "package.json",
        ),
      );
      await _withFileMutation(
        zodPkgPath,
        (buf) => {
          return Buffer.from(`${buf.toString("utf8")} `);
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );

      await _withFileMutation(
        join(workspace, "pnpm-lock.yaml"),
        (buf) => {
          return Buffer.from(
            buf
              .toString("utf8")
              .replace(
                "sha512-Uqn3wKZchhXTjKfObex2k9et2PL1DT7GYdDBHtrO8LqWOXd7pZoHxNmsalYUFxKLDCX/hwDzEC4Ja0Zs5wjC/A==",
                "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
              ),
          );
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );

      const vccLinkPath = join(
        workspace,
        "birds",
        "magpie-legacy",
        "node_modules",
        "@sting8k",
        "pi-vcc",
      );
      const fakeVccDir = join(
        workspace,
        "node_modules",
        ".pnpm",
        "fake-vcc-entry",
      );
      await mkdir(fakeVccDir, { recursive: true });
      await writeFile(
        join(fakeVccDir, "package.json"),
        JSON.stringify({
          name: "@sting8k/pi-vcc",
          version: "0.13.1",
          main: "other.ts",
        }),
      );
      await writeFile(join(fakeVccDir, "other.ts"), "export {};\n");
      const originalVccTarget = await realpath(vccLinkPath);
      await unlink(vccLinkPath);
      await symlink(fakeVccDir, vccLinkPath);
      try {
        await expect(verifyBaseline(workspace)).rejects.toThrow();
      } finally {
        await unlink(vccLinkPath);
        await symlink(originalVccTarget, vccLinkPath);
        await rm(fakeVccDir, { recursive: true, force: true });
      }

      // 4. Semantic wire verification and drift (even after refreshing source hashes).
      const bareCapture = await _captureArmWire({
        label: "bare-pi",
        cwd,
        home: join(probeRoot, "home-bare"),
        repoRoot: REPO_ROOT,
      });
      const legacyCapture = await _captureArmWire({
        label: "magpie-legacy",
        cwd,
        home: join(probeRoot, "home-legacy"),
        repoRoot: REPO_ROOT,
      });
      const currentCapture = await _captureArmWire({
        label: "magpie",
        cwd,
        home: join(probeRoot, "home-current"),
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
      }).not.toThrow();
      expect(() => {
        assertWire({
          arm: "magpie-legacy",
          request: legacyCapture.request,
          packageDir: legacyCapture.packageDir,
          cwd,
          root: REPO_ROOT,
        });
      }).not.toThrow();

      // Default container paths work without explicit substitution overrides.
      const canonicalLegacy = _toCanonicalRequest({
        request: legacyCapture.request,
        packageDir: legacyCapture.packageDir,
        cwd,
      });
      expect(() => {
        assertWire({ arm: "magpie-legacy", request: canonicalLegacy });
      }).not.toThrow();
      // Undeclared host path fails when no substitution is passed.
      expect(() => {
        assertWire({ arm: "magpie-legacy", request: legacyCapture.request });
      }).toThrow();

      const semanticMutations: ChatRequest[] = [
        (() => {
          const changed = structuredClone(canonicalLegacy);
          changed.tools.reverse();
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          const firstTool = changed.tools[0];
          if (firstTool !== undefined) {
            firstTool.function.description = `${firstTool.function.description} extra`;
          }
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          changed.tools.pop();
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          changed["temperature"] = 0;
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          changed.model = "other-model";
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          const sys = changed.messages[0];
          if (sys !== undefined && typeof sys.content === "string") {
            sys.content = `${sys.content}\n<extra>drift</extra>`;
          }
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          const sys = changed.messages[0];
          if (sys !== undefined && typeof sys.content === "string") {
            sys.content = sys.content.replace(
              "Magpie is an offline",
              "Magpie is an online",
            );
          }
          return changed;
        })(),
        (() => {
          const changed = structuredClone(canonicalLegacy);
          changed.messages.push({ role: "system", content: "injected" });
          return changed;
        })(),
      ];

      // Refreshing a source hash in the workspace manifest cannot silence assertWire.
      await _withFileMutation(
        legacyManifestPath,
        (buf) => {
          const parsed = JSON.parse(buf.toString("utf8")) as {
            ownedInputs: Record<string, string>;
          };
          parsed.ownedInputs["birds/magpie-legacy/SYSTEM.md"] = "0".repeat(64);
          return Buffer.from(`${JSON.stringify(parsed, undefined, 2)}\n`);
        },
        async () => {
          semanticMutations.forEach((changed) => {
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

      // 5. Initial current/legacy parity and independence after changing current Magpie.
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
      expect(
        _normalizeParityArgv({
          argv: currentCapture.childArgv,
          home: join(probeRoot, "home-current"),
          birdName: "magpie",
        }),
      ).toEqual(
        _normalizeParityArgv({
          argv: legacyCapture.childArgv,
          home: join(probeRoot, "home-legacy"),
          birdName: "magpie-legacy",
        }),
      );

      const frozen = structuredClone(legacyFp);
      await writeFile(
        join(workspace, "birds", "magpie", "SYSTEM.md"),
        "# Evolved Magpie\n\nCompletely different current prompt.\n",
        "utf8",
      );
      // Also verify adding a root operator script and tooling file leaves arms valid.
      const rootPkgPath = join(workspace, "package.json");
      const rootPkg = JSON.parse(await readFile(rootPkgPath, "utf8")) as {
        scripts: Record<string, string>;
      };
      rootPkg.scripts["magpie-eval"] = "node scripts/magpie-eval/main.ts";
      await writeFile(
        rootPkgPath,
        `${JSON.stringify(rootPkg, undefined, 2)}\n`,
      );
      await mkdir(join(workspace, "scripts", "magpie-eval", "cli"), {
        recursive: true,
      });
      await writeFile(
        join(workspace, "scripts", "magpie-eval", "cli", "cli.ts"),
        "export const cli = true;\n",
      );

      expect(await verifyBaseline(workspace)).toEqual(verified);
      const afterLegacyCapture = await _captureArmWire({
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

      // 6. Common-parameter mismatch in comparison manifest rejects.
      await _withFileMutation(
        join(workspace, "evals", "magpie", "comparison.v1.json"),
        (buf) => {
          const parsed = JSON.parse(buf.toString("utf8")) as {
            common: { commonFlags: string[] };
          };
          parsed.common.commonFlags.push("--extra");
          return Buffer.from(`${JSON.stringify(parsed, undefined, 2)}\n`);
        },
        async () => {
          await expect(verifyBaseline(workspace)).rejects.toThrow();
        },
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(probeRoot, { recursive: true, force: true });
    }
  }, 180_000);

  it("stores only hashes and byte counts with no personal paths in sealed artifacts", async () => {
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

  it("rejects symlinked evals/magpie/goldens and scripts/magpie-eval/barePi directories", async () => {
    const workspace = await _createWorkspaceCopy();
    try {
      const goldensDir = join(workspace, "evals", "magpie", "goldens");
      const movedGoldens = join(workspace, "moved-goldens");
      await rename(goldensDir, movedGoldens);
      await symlink(movedGoldens, goldensDir);
      await expect(verifyBaseline(workspace)).rejects.toThrow();
      await unlink(goldensDir);
      await rename(movedGoldens, goldensDir);

      const barePiDir = join(workspace, "scripts", "magpie-eval", "barePi");
      const movedBarePi = join(workspace, "moved-barePi");
      await rename(barePiDir, movedBarePi);
      await symlink(movedBarePi, barePiDir);
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
