import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../baseline/baseline.ts";
import { makeSiblingRuntimeDirFromOut } from "../../campaign/recovery.ts";
import { readEvidence, saveEvidence } from "../../evidence/evidence.ts";
import { preparePrivateSiblingStagedCache } from "../../stage/stagedCache.ts";
import { parseEvalArgs, runEval } from "../cli.ts";
import { makeCampaign } from "./cliTestFixtures.ts";
import {
  captureStreams,
  getPins,
  REPO_ROOT,
  verifyCachedBaseline,
} from "./cliTestHelpers.ts";

const execFileAsync = promisify(execFile);

describe("staged cache extraction and L1 rollback on failure", () => {
  beforeAll(async () => {
    await getPins();
  }, 30_000);

  it("extracts verified archives with container-readable perms and rolls back L1 on failure", async () => {
    const pins = await getPins();
    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-cli-cache-")),
    );
    const inputs = join(sandbox, "prepare-inputs");
    const out = join(sandbox, "campaign-cache");
    const tmpPack = join(sandbox, "pack-src");
    try {
      await mkdir(join(inputs, "runtime", "bin"), {
        recursive: true,
        mode: 0o755,
      });
      await mkdir(join(inputs, "runtime", "workspace", "node_modules"), {
        recursive: true,
        mode: 0o755,
      });
      await mkdir(join(inputs, "uv-tools"), { recursive: true, mode: 0o700 });
      await mkdir(join(inputs, "verifier", "apt"), {
        recursive: true,
        mode: 0o700,
      });
      await mkdir(join(inputs, "tasks", "constraints-scheduling"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        join(inputs, "runtime", "workspace", "package.json"),
        '{"name":"aiviary"}\n',
        { mode: 0o644 },
      );
      await symlink(
        "../package.json",
        join(inputs, "runtime", "workspace", "node_modules", "pkg-link"),
      );
      await writeFile(
        join(inputs, "runtime", "bin", "node"),
        "#!/bin/sh\necho node\n",
        { mode: 0o755 },
      );
      await writeFile(
        join(inputs, "verifier", "apt", "Packages"),
        "Package: curl\n",
        { mode: 0o644 },
      );
      await writeFile(
        join(inputs, "tasks", "constraints-scheduling", "instruction.md"),
        "Solve task.\n",
        { mode: 0o644 },
      );

      await mkdir(join(tmpPack, "ws", "scripts"), { recursive: true });
      await writeFile(
        join(tmpPack, "ws", "scripts", "entry.ts"),
        "export const ok = true;\n",
        { mode: 0o600 },
      );
      await execFileAsync("tar", [
        "-czf",
        join(inputs, "runtime", "workspace.tar.gz"),
        "-C",
        join(tmpPack, "ws"),
        ".",
      ]);
      await mkdir(join(tmpPack, "smevals"), { recursive: true });
      await writeFile(
        join(tmpPack, "smevals", "smevals-marker.txt"),
        "smevals-0.2.0\n",
      );
      await execFileAsync("tar", [
        "-cf",
        join(inputs, "uv-tools", "smevals-0.2.0.tar"),
        "-C",
        join(tmpPack, "smevals"),
        ".",
      ]);
      await mkdir(join(tmpPack, "harbor"), { recursive: true });
      await writeFile(
        join(tmpPack, "harbor", "harbor-marker.txt"),
        "harbor-0.30.0\n",
      );
      await execFileAsync("tar", [
        "-cf",
        join(inputs, "uv-tools", "harbor-0.30.0.tar"),
        "-C",
        join(tmpPack, "harbor"),
        ".",
      ]);

      const expectedArchiveSha256 = {
        "runtime/workspace.tar.gz": sha256Hex(
          await readFile(join(inputs, "runtime", "workspace.tar.gz")),
        ),
        "uv-tools/smevals-0.2.0.tar": sha256Hex(
          await readFile(join(inputs, "uv-tools", "smevals-0.2.0.tar")),
        ),
        "uv-tools/harbor-0.30.0.tar": sha256Hex(
          await readFile(join(inputs, "uv-tools", "harbor-0.30.0.tar")),
        ),
      };

      const code = await runEval(
        parseEvalArgs(["stage", "--inputs", inputs, "--out", out]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          stageInputs: async (opts) => {
            const campaign = makeCampaign(pins, {
              L1: "passed",
              L2: "pending",
              L3: "pending",
              L4: "pending",
              L5: "pending",
            });
            await preparePrivateSiblingStagedCache({
              canonicalInputs: opts.inputs,
              canonicalOut: opts.out,
              runId: campaign.runId,
              expectedArchiveSha256,
            });
            await saveEvidence({
              out: opts.out,
              inputs: opts.inputs,
              kind: "campaign",
              value: campaign,
            });
            return campaign;
          },
          ...captureStreams(),
        },
      );
      expect(code).toBe(0);

      const runtimeDir = makeSiblingRuntimeDirFromOut(out);
      const stagedDir = join(runtimeDir, "staged");
      expect(
        await readFile(
          join(stagedDir, "runtime", "workspace", "scripts", "entry.ts"),
          "utf8",
        ),
      ).toContain("ok = true");
      expect((await lstat(join(stagedDir, "runtime"))).mode & 0o777).toBe(
        0o755,
      );
      expect(
        (await lstat(join(stagedDir, "runtime", "workspace"))).mode & 0o777,
      ).toBe(0o755);
      expect(
        (
          await lstat(
            join(stagedDir, "runtime", "workspace", "scripts", "entry.ts"),
          )
        ).mode & 0o444,
      ).toBe(0o444);
      expect(
        (await lstat(join(stagedDir, "runtime", "bin", "node"))).mode & 0o777,
      ).toBe(0o755);
      expect(
        await readFile(
          join(stagedDir, "uv-tools", "smevals-cache", "smevals-marker.txt"),
          "utf8",
        ),
      ).toContain("smevals-0.2.0");
      expect(
        await readFile(
          join(stagedDir, "uv-tools", "harbor-cache", "harbor-marker.txt"),
          "utf8",
        ),
      ).toContain("harbor-0.30.0");
      expect((await lstat(runtimeDir)).mode & 0o777).toBe(0o700);
      expect(
        (await lstat(join(stagedDir, "cache-manifest.json"))).mode & 0o777,
      ).toBe(0o600);
      expect((await lstat(out)).mode & 0o777).toBe(0o700);

      const badInputs = join(sandbox, "bad-inputs");
      const badOut = join(sandbox, "bad-campaign");
      await mkdir(join(badInputs, "tasks", "constraints-scheduling"), {
        recursive: true,
        mode: 0o700,
      });
      await symlink(
        "/etc/hosts",
        join(badInputs, "tasks", "constraints-scheduling", "evil-link"),
      );
      const badCode = await runEval(
        parseEvalArgs(["stage", "--inputs", badInputs, "--out", badOut]),
        {
          repoRoot: REPO_ROOT,
          isInteractive: false,
          verifyRepoBaseline: verifyCachedBaseline,
          stageInputs: async (opts) => {
            const campaign = makeCampaign(pins, {
              L1: "passed",
              L2: "pending",
              L3: "pending",
              L4: "pending",
              L5: "pending",
            });
            await preparePrivateSiblingStagedCache({
              canonicalInputs: opts.inputs,
              canonicalOut: opts.out,
              runId: campaign.runId,
            });
            await saveEvidence({
              out: opts.out,
              inputs: opts.inputs,
              kind: "campaign",
              value: campaign,
            });
            return campaign;
          },
          ...captureStreams(),
        },
      );
      expect(badCode).toBe(1);
      await expect(readEvidence(badOut)).rejects.toThrow();
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
