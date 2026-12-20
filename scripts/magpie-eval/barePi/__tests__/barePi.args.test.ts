import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertUnoccupiedEvalHome,
  buildArmArgv,
  buildSterileArmEnv,
  EVAL_HOME_DIR,
  EVAL_NODE_PATH,
  EVAL_PATH,
  validateTaskStdinBytes,
  writeBarePiModelsConfig,
} from "../barePi.ts";
import type { Arm } from "../barePi.ts";

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const BARE_MAIN = join(
  REPO_ROOT,
  "scripts",
  "magpie-eval",
  "barePi",
  "main.ts",
);

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const real = await realpath(raw);
  tempDirs.push(real);
  return real;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("buildArmArgv and evaluation helpers", () => {
  it("resolves exact container argv and sterile environments for A and B", () => {
    const arms: Arm[] = ["bare-pi", "magpie-legacy"];
    expect(arms).toHaveLength(2);
    expect(buildArmArgv("bare-pi")).toEqual([
      EVAL_NODE_PATH,
      "/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts",
    ]);
    expect(buildArmArgv("magpie-legacy")).toEqual([
      EVAL_NODE_PATH,
      "/opt/m2/workspace/birds/magpie-legacy/src/main.ts",
      "--mode",
      "json",
      "--print",
    ]);
    expect(() => {
      return buildArmArgv("magpie" as Arm);
    }).toThrow();

    const envA = buildSterileArmEnv({ arm: "bare-pi" });
    expect(envA["TZ"]).toBe("UTC");
    expect(envA["LANG"]).toBe("C.UTF-8");
    expect(envA["MAGPIE_LEGACY_HOME"]).toBeUndefined();
    expect(envA["OPENAI_API_KEY"]).toBeUndefined();
    expect(envA["MAGPIE_EVAL_HOME"]).toBeUndefined();

    const envB = buildSterileArmEnv({ arm: "magpie-legacy" });
    expect(envB["TZ"]).toBe("UTC");
    expect(envB["LANG"]).toBe("C.UTF-8");
    expect(envB["MAGPIE_LEGACY_HOME"]).toBe(EVAL_HOME_DIR);
    expect(envB["MAGPIE_HOME"]).toBeUndefined();
    expect(envB["OPENAI_API_KEY"]).toBeUndefined();
  });

  it("writes an independent exclusive Ollama-only models.json", async () => {
    const dir = await _makeTempDir("bare-models-");
    await writeBarePiModelsConfig(dir);
    const parsed = JSON.parse(
      await readFile(join(dir, "models.json"), "utf8"),
    ) as unknown;
    expect(parsed).toEqual({
      providers: {
        ollama: {
          baseUrl: "http://localhost:11434/v1",
          api: "openai-completions",
          apiKey: "ollama",
          models: [
            {
              id: "inkling-2-mini-128k",
              name: "inkling-2-mini-128k",
              input: ["text"],
              contextWindow: 131072,
              maxTokens: 32768,
              compat: { maxTokensField: "max_tokens" },
            },
          ],
        },
      },
    });
    await expect(writeBarePiModelsConfig(dir)).rejects.toThrow();
  });

  it("rejects occupied evaluation homes and invalid task stdin bytes", async () => {
    const emptyHome = await _makeTempDir("bare-empty-");
    await assertUnoccupiedEvalHome(emptyHome);
    await assertUnoccupiedEvalHome(join(emptyHome, "fresh-subdir"));

    await mkdir(join(emptyHome, "launch", "package"), { recursive: true });
    await expect(assertUnoccupiedEvalHome(emptyHome)).rejects.toThrow();

    const sessionHome = await _makeTempDir("bare-sess-");
    await mkdir(join(sessionHome, "agent", "sessions"), { recursive: true });
    await expect(assertUnoccupiedEvalHome(sessionHome)).rejects.toThrow();

    const realAncestor = await _makeTempDir("bare-real-anc-");
    const linkParent = await _makeTempDir("bare-link-parent-");
    const linkAncestor = join(linkParent, "alias");
    await symlink(realAncestor, linkAncestor);
    await expect(
      assertUnoccupiedEvalHome(join(linkAncestor, "child", "home")),
    ).rejects.toThrow(/symlink/i);
    expect(await readdir(realAncestor)).toEqual([]);

    expect(
      validateTaskStdinBytes(Buffer.from("Fix the bug.\n", "utf8")).toString(
        "utf8",
      ),
    ).toBe("Fix the bug.\n");
    expect(
      validateTaskStdinBytes(Buffer.alloc(1024 * 1024, 0x61)),
    ).toHaveLength(1024 * 1024);
    expect(() => {
      return validateTaskStdinBytes(Buffer.from("", "utf8"));
    }).toThrow();
    expect(() => {
      return validateTaskStdinBytes(Buffer.from("   \n\t\r  ", "utf8"));
    }).toThrow(/whitespace/i);
    expect(() => {
      return validateTaskStdinBytes(Buffer.alloc(1024 * 1024 + 1, 0x61));
    }).toThrow(/1 MiB/i);
    expect(() => {
      return validateTaskStdinBytes(Buffer.from([0x61, 0x00, 0x62]));
    }).toThrow();
    expect(() => {
      return validateTaskStdinBytes(Buffer.from([0xff, 0xfe]));
    }).toThrow();
  });

  it("rejects invalid piped stdin in main.ts before spawning pi", async () => {
    const root = await _makeTempDir("bare-stdin-");
    const cwd = join(root, "app");
    await mkdir(cwd, { recursive: true });
    const badInputs: Array<{ label: string; bytes: Buffer }> = [
      { label: "empty", bytes: Buffer.alloc(0) },
      { label: "whitespace", bytes: Buffer.from("   \n\t ") },
      { label: "oversized", bytes: Buffer.alloc(1024 * 1024 + 1, 0x61) },
      { label: "nul", bytes: Buffer.from([0x61, 0x00, 0x62]) },
      { label: "invalid-utf8", bytes: Buffer.from([0xff, 0xfe]) },
    ];
    await Promise.all(
      badInputs.map(async ({ label, bytes }) => {
        const evalHome = join(root, `home-${label}`);
        const result = spawnSync(process.execPath, [BARE_MAIN], {
          cwd,
          env: {
            PATH: EVAL_PATH,
            HOME: "/nonexistent",
            MAGPIE_EVAL_HOME: evalHome,
          },
          input: bytes,
          timeout: 10000,
        });
        expect(result.status, `${label} should fail`).toBe(1);
        expect(
          await readdir(evalHome).catch(() => {
            return [];
          }),
        ).toEqual([]);
      }),
    );
  });
});
