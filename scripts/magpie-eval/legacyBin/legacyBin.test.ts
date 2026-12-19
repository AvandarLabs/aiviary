import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { probeLaunch } from "../launchProbe/launchProbe.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MAGPIE_DIR = join(REPO_ROOT, "birds", "magpie");
const LEGACY_DIR = join(REPO_ROOT, "birds", "magpie-legacy");
const MAGPIE_MAIN = join(MAGPIE_DIR, "src", "main.ts");
const LEGACY_MAIN = join(LEGACY_DIR, "src", "main.ts");
const BIRDS_CLI = join(REPO_ROOT, "scripts", "birds", "birds.ts");

const tempDirs: string[] = [];

async function _makeTempDir(prefix: string): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const real = await realpath(raw);
  tempDirs.push(real);
  return real;
}

function _runBirds(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [BIRDS_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15000,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("magpie-legacy independent bird discovery and isolation", () => {
  it("discovers and starts the frozen command independently", async () => {
    const root = await _makeTempDir("legacy-bin-");
    const binDir = join(root, "bin");
    const home = join(root, "home");
    const currentHome = join(home, ".magpie");
    const legacyHome = join(home, ".magpie-legacy");
    const project = join(root, "project");
    await mkdir(binDir, { recursive: true });
    await mkdir(join(currentHome, "agent"), { recursive: true });
    await mkdir(join(legacyHome, "agent"), { recursive: true });
    await mkdir(project, { recursive: true });
    await writeFile(
      join(currentHome, "agent", "models.json"),
      "{current-sentinel",
    );
    await writeFile(
      join(legacyHome, "agent", "models.json"),
      "{legacy-sentinel",
    );

    const listResult = _runBirds(["list", "--bin-dir", binDir]);
    expect(listResult.status, listResult.stderr).toBe(0);
    const list = listResult.stdout;
    expect(list).toContain("magpie-legacy");
    expect(list).toContain("magpie");

    const linkResult = _runBirds([
      "link",
      "magpie-legacy",
      "--bin-dir",
      binDir,
    ]);
    expect(linkResult.status, linkResult.stderr).toBe(0);
    const linkedPath = join(binDir, "magpie-legacy");
    expect(lstatSync(linkedPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkedPath)).toBe(LEGACY_MAIN);
    expect((lstatSync(LEGACY_MAIN).mode & 0o111) !== 0).toBe(true);

    const sharedEnv = {
      PATH: process.env["PATH"],
      HOME: home,
      MAGPIE_HOME: currentHome,
      MAGPIE_OFFLINE: "0",
      MAGPIE_LEGACY_HOME: legacyHome,
      MAGPIE_LEGACY_OFFLINE: "0",
    };

    const helpProbe = await probeLaunch({
      entry: LEGACY_MAIN,
      args: ["--help"],
      cwd: project,
      env: sharedEnv,
      protectedRoots: [currentHome],
      birdHome: legacyHome,
      home,
    });
    expect(helpProbe.exitCode, helpProbe.stderr).toBe(0);
    const help = helpProbe.stdout;
    expect(help).toContain("MAGPIE_LEGACY_HOME");
    expect(help).not.toContain("MAGPIE_HOME");
    const legacyRun = await probeLaunch({
      entry: LEGACY_MAIN,
      args: ["--mode", "json", "--print"],
      cwd: project,
      env: sharedEnv,
      input: "Reply with OK.\n",
      protectedRoots: [currentHome],
      birdHome: legacyHome,
      home,
    });
    expect(legacyRun.exitCode, legacyRun.stderr).toBe(0);
    const currentHomeReads = legacyRun.protectedOperations.length;
    expect(currentHomeReads).toBe(0);

    // Reverse: running current magpie must never read or touch legacyHome.
    const currentHelp = await probeLaunch({
      entry: MAGPIE_MAIN,
      args: ["--help"],
      cwd: project,
      env: sharedEnv,
      protectedRoots: [legacyHome],
      birdHome: currentHome,
      home,
    });
    expect(currentHelp.exitCode, currentHelp.stderr).toBe(0);
    expect(currentHelp.stdout).toContain("MAGPIE_HOME");
    expect(currentHelp.stdout).not.toContain("MAGPIE_LEGACY_HOME");
    const currentRun = await probeLaunch({
      entry: MAGPIE_MAIN,
      args: ["--mode", "json", "--print"],
      cwd: project,
      env: sharedEnv,
      input: "Reply with OK.\n",
      protectedRoots: [legacyHome],
      birdHome: currentHome,
      home,
    });
    expect(currentRun.exitCode, currentRun.stderr).toBe(0);
    expect(currentRun.protectedOperations.length).toBe(0);

    // Also verify default homes (~/.magpie-legacy vs ~/.magpie) do not overlap.
    const defaultEnv = { PATH: process.env["PATH"], HOME: home };
    const defaultLegacy = await probeLaunch({
      entry: LEGACY_MAIN,
      args: ["--mode", "json", "--print"],
      cwd: project,
      env: defaultEnv,
      input: "Reply with OK.\n",
      protectedRoots: [currentHome],
      birdHome: legacyHome,
      home,
    });
    expect(defaultLegacy.exitCode, defaultLegacy.stderr).toBe(0);
    expect(defaultLegacy.protectedOperations.length).toBe(0);

    const unlinkResult = _runBirds([
      "unlink",
      "magpie-legacy",
      "--bin-dir",
      binDir,
    ]);
    expect(unlinkResult.status, unlinkResult.stderr).toBe(0);
    expect(existsSync(linkedPath)).toBe(false);
  }, 60000);

  it("preserves exact pinned SYSTEM.md and vendor SHA-256 digests and independent package pins", async () => {
    const pinnedDigests: Array<[string, string]> = [
      [
        "SYSTEM.md",
        "da7862016e38afce748160a7ce51218cca8e86998c24811aefc300f70bf0a522",
      ],
      [
        join("vendor", "LICENSE"),
        "315763394315307da76869be4ac3cd02537dca13544fa7529c3f7911df6cd324",
      ],
      [
        join("vendor", "read-dir-redirect.ts"),
        "00ba30af0d4aad45145534ea892f7d2b61ee9ae32e572520f57be75a55fedbfe",
      ],
      [
        join("vendor", "repetition-loop-abort.ts"),
        "b32e5523fd74f3720535090b9bce0a748fa0c3e970099e5ffaa3b1aaed1dfcbd",
      ],
    ];
    await Promise.all(
      pinnedDigests.map(async ([rel, expectedSha256]) => {
        const legacyBytes = await readFile(join(LEGACY_DIR, rel));
        const actualSha256 = createHash("sha256")
          .update(legacyBytes)
          .digest("hex");
        expect(actualSha256, `${rel} digest must match 6d53a52`).toBe(
          expectedSha256,
        );
      }),
    );

    const manifest = JSON.parse(
      readFileSync(join(LEGACY_DIR, "package.json"), "utf8"),
    ) as {
      name: string;
      private: boolean;
      bin: Record<string, string>;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(manifest.name).toBe("@avandar/magpie-legacy");
    expect(manifest.private).toBe(true);
    expect(manifest.bin).toEqual({ "magpie-legacy": "src/main.ts" });
    expect(manifest.scripts["bird:link"]).toContain("link magpie-legacy");
    expect(manifest.scripts["bird:unlink"]).toContain("unlink magpie-legacy");
    expect(manifest.dependencies).toEqual({
      "@avandar/aiviary-core": "workspace:*",
      "@earendil-works/pi-coding-agent": "1.8.0",
      "@sting8k/pi-vcc": "0.13.1",
    });

    const mainSource = await readFile(LEGACY_MAIN, "utf8");
    expect(mainSource).not.toContain("../magpie");
  });
});
