import {
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalizeJson, sha256Hex, verifyBaseline } from "../baseline.ts";
import {
  createWorkspaceCopy,
  REPO_ROOT,
  withFileMutation,
} from "./baselineTestHelpers.ts";

/** Appends `suffix` to a UTF-8 file and asserts verification fails. */
async function _assertAppendRejects(
  workspace: string,
  relPath: readonly string[],
  suffix: string,
): Promise<void> {
  await withFileMutation(
    join(workspace, ...relPath),
    (buf) => {
      return Buffer.from(`${buf.toString("utf8")}${suffix}`);
    },
    async () => {
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    },
  );
}

describe("baseline source, order, dependency, and symlink drift", () => {
  let workspace = "";

  beforeAll(async () => {
    workspace = await createWorkspaceCopy();
  }, 60_000);

  afterAll(async () => {
    if (workspace !== "") {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("verifies repository baseline and identical workspace copy", async () => {
    const verified = await verifyBaseline(REPO_ROOT);
    expect(verified.bareId).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.legacyId).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.commonId).toMatch(/^[0-9a-f]{64}$/);
    expect(verified.bareId).not.toBe(verified.legacyId);
    expect(await verifyBaseline(workspace)).toEqual(verified);
  }, 60_000);

  it("rejects source drift in legacy, bare wrapper, core, and extra files", async () => {
    await _assertAppendRejects(
      workspace,
      ["birds", "magpie-legacy", "SYSTEM.md"],
      "\n",
    );
    await _assertAppendRejects(
      workspace,
      ["scripts", "magpie-eval", "barePi", "barePi.ts"],
      "\n// drift\n",
    );
    await _assertAppendRejects(
      workspace,
      ["packages", "core", "src", "isolatedPi", "isolatedPi.ts"],
      "\n// drift\n",
    );
    const extraFile = join(
      workspace,
      "birds",
      "magpie-legacy",
      "src",
      "unexpected.ts",
    );
    await writeFile(extraFile, "export const x = 1;\n", "utf8");
    try {
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    } finally {
      await unlink(extraFile);
    }
  }, 60_000);

  it("rejects symlinked source entries and swapped extension order", async () => {
    const linkPath = join(
      workspace,
      "birds",
      "magpie-legacy",
      "src",
      "sneaky-link.ts",
    );
    await symlink(
      join(workspace, "birds", "magpie-legacy", "src", "brand.ts"),
      linkPath,
    );
    try {
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    } finally {
      await unlink(linkPath);
    }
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
  }, 60_000);

  it("rejects installed package byte drift and lockfile SRI drift", async () => {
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
    await withFileMutation(
      zodPkgPath,
      (buf) => {
        return Buffer.from(`${buf.toString("utf8")} `);
      },
      async () => {
        await expect(verifyBaseline(workspace)).rejects.toThrow();
      },
    );
    await withFileMutation(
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
  }, 60_000);

  it("rejects VCC resolution drift and comparison common-param drift", async () => {
    const vccLink = join(
      workspace,
      "birds",
      "magpie-legacy",
      "node_modules",
      "@sting8k",
      "pi-vcc",
    );
    const fakeVcc = join(workspace, "node_modules", ".pnpm", "fake-vcc-entry");
    await mkdir(fakeVcc, { recursive: true });
    await writeFile(
      join(fakeVcc, "package.json"),
      JSON.stringify({
        name: "@sting8k/pi-vcc",
        version: "0.13.1",
        main: "other.ts",
      }),
    );
    await writeFile(join(fakeVcc, "other.ts"), "export {};\n");
    const originalTarget = await realpath(vccLink);
    await unlink(vccLink);
    await symlink(fakeVcc, vccLink);
    try {
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    } finally {
      await unlink(vccLink);
      await symlink(originalTarget, vccLink);
      await rm(fakeVcc, { recursive: true, force: true });
    }
    await withFileMutation(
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
  }, 60_000);

  it("rejects symlinked goldens and barePi directories", async () => {
    const goldensDir = join(workspace, "evals", "magpie", "goldens");
    const movedGoldens = join(workspace, "moved-goldens");
    await rename(goldensDir, movedGoldens);
    await symlink(movedGoldens, goldensDir);
    try {
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    } finally {
      await unlink(goldensDir);
      await rename(movedGoldens, goldensDir);
    }
    const barePiDir = join(workspace, "scripts", "magpie-eval", "barePi");
    const movedBarePi = join(workspace, "moved-barePi");
    await rename(barePiDir, movedBarePi);
    await symlink(movedBarePi, barePiDir);
    try {
      await expect(verifyBaseline(workspace)).rejects.toThrow();
    } finally {
      await unlink(barePiDir);
      await rename(movedBarePi, barePiDir);
    }
  }, 60_000);
});
