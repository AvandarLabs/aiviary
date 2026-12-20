import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../../baseline/baseline.ts";
import { hashDirectoryTree } from "../../fixtures/fixtures.ts";
import { OUTER_TASKS } from "../../schedule/schedule.ts";
import { REQUIRED_VERIFIER_WHEELS } from "../stage.ts";
import type {
  DockerImageInfo,
  StageManifest,
  VerifiedTaskHashes,
} from "../stage.ts";

/** Creates the base directory layout under `inputsDir`. */
export async function mkdirSyntheticInputs(inputsDir: string): Promise<void> {
  const dirs: ReadonlyArray<readonly [string[], number]> = [
    [["tasks"], 0o700],
    [["images"], 0o700],
    [["runtime", "bin"], 0o755],
    [["runtime", "workspace", "node_modules", ".pnpm"], 0o755],
    [["verifier", "apt"], 0o755],
    [["verifier", "uv-installer"], 0o755],
    [["verifier", "python"], 0o755],
    [["verifier", "wheels"], 0o755],
    [["uv-tools"], 0o755],
  ];
  await Promise.all(
    dirs.map(([parts, mode]) => {
      return mkdir(join(inputsDir, ...parts), { recursive: true, mode });
    }),
  );
}

/** Seeds runtime node, workspace archive, uv-tools, and base image tars. */
export async function seedRuntimeAndImages(inputsDir: string): Promise<{
  nodeBinSha: string;
  workspaceArchiveSha: string;
  smevalsSha: string;
  harborSha: string;
  innerTarSha: string;
  supervisorTarSha: string;
}> {
  const nodeBin = join(inputsDir, "runtime", "bin", "node");
  await writeFile(nodeBin, "#!/bin/sh\necho v26.15.0\n", { mode: 0o755 });
  await writeFile(
    join(inputsDir, "runtime", "workspace", "package.json"),
    '{"name":"aiviary-staged"}\n',
    { mode: 0o644 },
  );
  await symlink(
    ".pnpm",
    join(inputsDir, "runtime", "workspace", "node_modules", "linked-dep"),
  );
  const workspaceArchive = join(inputsDir, "runtime", "workspace.tar.gz");
  await writeFile(workspaceArchive, "deterministic-workspace-tar-gz\n", {
    mode: 0o644,
  });
  const smevalsPath = join(inputsDir, "uv-tools", "smevals-0.2.0.whl");
  const harborPath = join(inputsDir, "uv-tools", "harbor-0.30.0.whl");
  const innerTar = join(inputsDir, "images", "inner.tar");
  const supervisorTar = join(inputsDir, "images", "supervisor.tar");
  await Promise.all([
    writeFile(smevalsPath, "smevals-0.2.0\n", { mode: 0o644 }),
    writeFile(harborPath, "harbor-0.30.0\n", { mode: 0o644 }),
    writeFile(innerTar, "inner-image-tar\n", { mode: 0o644 }),
    writeFile(supervisorTar, "supervisor-image-tar\n", { mode: 0o644 }),
  ]);
  return {
    nodeBinSha: sha256Hex(await readFile(nodeBin)),
    workspaceArchiveSha: sha256Hex(await readFile(workspaceArchive)),
    smevalsSha: sha256Hex(await readFile(smevalsPath)),
    harborSha: sha256Hex(await readFile(harborPath)),
    innerTarSha: sha256Hex(await readFile(innerTar)),
    supervisorTarSha: sha256Hex(await readFile(supervisorTar)),
  };
}

/** Seeds synthetic Python wheel files and returns their manifest map. */
async function _seedVerifierWheels(
  inputsDir: string,
): Promise<StageManifest["verifierDeps"]["wheels"]> {
  const wheelsRecord: Record<
    string,
    { version: string; file: string; sha256: string }
  > = {};
  for (const wheel of REQUIRED_VERIFIER_WHEELS) {
    const fileName = `${wheel.name.replace(/-/g, "_")}-${wheel.version}-py3-none-any.whl`;
    const content = `wheel:${wheel.name}==${wheel.version}\n`;
    await writeFile(join(inputsDir, "verifier", "wheels", fileName), content, {
      mode: 0o644,
    });
    wheelsRecord[wheel.name] = {
      version: wheel.version,
      file: `verifier/wheels/${fileName}`,
      sha256: sha256Hex(content),
    };
  }
  return wheelsRecord as StageManifest["verifierDeps"]["wheels"];
}

/** Writes verifier replay-manifest.json for synthetic uv URLs. */
async function _writeSyntheticReplayManifest(
  inputsDir: string,
  uvInstallSha: string,
  uvDistSha: string,
): Promise<void> {
  await writeFile(
    join(inputsDir, "verifier", "replay-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        urls: {
          "https://astral.sh/uv/0.9.5/install.sh": {
            path: "/run/m2/verifier-replay/uv-installer/install.sh",
            sha256: uvInstallSha,
          },
          "https://github.com/astral-sh/uv/releases/download/0.9.5/uv-aarch64-unknown-linux-gnu.tar.gz":
            {
              path: "/run/m2/verifier-replay/uv-installer/uv-aarch64-unknown-linux-gnu.tar.gz",
              sha256: uvDistSha,
            },
        },
      },
      undefined,
      2,
    )}\n`,
    { mode: 0o644 },
  );
}

/** Seeds verifier apt, uv installer/dist, Python, replay manifest, wheels. */
export async function seedVerifierFiles(
  inputsDir: string,
): Promise<StageManifest["verifierDeps"]> {
  const files: ReadonlyArray<readonly [string, string, number]> = [
    ["verifier/apt/curl_8.5.0_arm64.deb", "synthetic-curl-deb\n", 0o644],
    ["verifier/apt/Packages", "Package: curl\nVersion: 8.5.0\n", 0o644],
    ["verifier/uv-installer/install.sh", "#!/bin/sh\necho uv 0.9.5\n", 0o755],
    [
      "verifier/uv-installer/uv-aarch64-unknown-linux-gnu.tar.gz",
      "synthetic-uv-0.9.5-tarball\n",
      0o644,
    ],
    ["verifier/python/python-3.13.tar.gz", "synthetic-python-3.13\n", 0o644],
  ];
  await Promise.all(
    files.map(([relativePath, content, mode]) => {
      return writeFile(join(inputsDir, ...relativePath.split("/")), content, {
        mode,
      });
    }),
  );
  const [aptSha, pkgSha, uvInstallSha, uvDistSha, pySha] = files.map(
    ([_path, content]) => {
      return sha256Hex(content);
    },
  );
  await _writeSyntheticReplayManifest(inputsDir, uvInstallSha!, uvDistSha!);
  return {
    uvVersion: "0.9.5",
    pythonVersion: "3.13",
    aptCurl: { file: files[0]![0], sha256: aptSha! },
    aptPackagesIndex: { file: files[1]![0], sha256: pkgSha! },
    uvInstaller: {
      url: "https://astral.sh/uv/0.9.5/install.sh",
      file: files[2]![0],
      sha256: uvInstallSha!,
    },
    uvDistribution: {
      url: "https://github.com/astral-sh/uv/releases/download/0.9.5/uv-aarch64-unknown-linux-gnu.tar.gz",
      file: files[3]![0],
      sha256: uvDistSha!,
    },
    pythonArchive: { file: files[4]![0], sha256: pySha! },
    wheels: await _seedVerifierWheels(inputsDir),
  };
}

/** Writes synthetic files for one outer task and computes its tree hashes. */
async function _writeOuterTaskFiles(
  taskDir: string,
  entry: Readonly<(typeof OUTER_TASKS)[number]>,
): Promise<VerifiedTaskHashes> {
  await mkdir(join(taskDir, "environment"), { recursive: true, mode: 0o755 });
  await mkdir(join(taskDir, "tests"), { recursive: true, mode: 0o755 });
  const instructionText = `Instruction for ${entry.id}\n`;
  const testShText = "#!/bin/sh\npytest /tests\n";
  await Promise.all([
    writeFile(join(taskDir, "instruction.md"), instructionText, {
      mode: 0o644,
    }),
    writeFile(
      join(taskDir, "environment", "Dockerfile"),
      "FROM debian:bookworm-slim\nWORKDIR /app\n",
      { mode: 0o644 },
    ),
    writeFile(join(taskDir, "tests", "test.sh"), testShText, { mode: 0o755 }),
    writeFile(
      join(taskDir, "tests", "test_outputs.py"),
      "def test_ok():\n    assert True\n",
      { mode: 0o644 },
    ),
  ]);
  const [envTree, testsTree] = await Promise.all([
    hashDirectoryTree(join(taskDir, "environment")),
    hashDirectoryTree(join(taskDir, "tests")),
  ]);
  return {
    harborDigest: entry.digest,
    instructionSha256: sha256Hex(instructionText),
    environmentTreeSha256: envTree.treeHash,
    testsTreeSha256: testsTree.treeHash,
    testShSha256: sha256Hex(testShText),
  };
}

/** Seeds one synthetic outer task directory and its image archive. */
async function _seedOneOuterTask(
  inputsDir: string,
  index: number,
  entry: Readonly<(typeof OUTER_TASKS)[number]>,
  imageMap: Map<string, DockerImageInfo>,
): Promise<{
  hashes: VerifiedTaskHashes;
  taskRecord: Record<string, unknown>;
}> {
  const hashes = await _writeOuterTaskFiles(
    join(inputsDir, "tasks", entry.id),
    entry,
  );
  const tarPath = join(inputsDir, "images", `${entry.id}.tar`);
  await writeFile(tarPath, `image-tar-${entry.id}\n`, { mode: 0o644 });
  const imageDigest = `sha256:${String(index + 4).repeat(64)}`;
  const layerDigest = `sha256:${String(index + 7).repeat(64)}`;
  imageMap.set(imageDigest, {
    imageId: imageDigest,
    digest: imageDigest,
    platform: "linux/arm64",
    layers: [layerDigest],
  });
  return {
    hashes,
    taskRecord: {
      id: entry.id,
      harborRef: entry.harborRef,
      upstreamRevision: "1".repeat(40),
      ...hashes,
      image: {
        imageId: imageDigest,
        platformDigest: imageDigest,
        archivePath: `images/${entry.id}.tar`,
        archiveSha256: sha256Hex(await readFile(tarPath)),
        layers: [layerDigest],
      },
    },
  };
}

/** Seeds all three allowlisted outer task directories and image archives. */
export async function seedOuterTasks(
  inputsDir: string,
  imageMap: Map<string, DockerImageInfo>,
): Promise<{
  tasksManifest: StageManifest["tasks"];
  expectedTaskHashes: Map<string, VerifiedTaskHashes>;
}> {
  const tasksManifest: Record<string, unknown> = {};
  const expectedTaskHashes = new Map<string, VerifiedTaskHashes>();
  for (const [index, entry] of OUTER_TASKS.entries()) {
    const seeded = await _seedOneOuterTask(inputsDir, index, entry, imageMap);
    expectedTaskHashes.set(entry.id, seeded.hashes);
    tasksManifest[entry.id] = seeded.taskRecord;
  }
  return {
    tasksManifest: tasksManifest as StageManifest["tasks"],
    expectedTaskHashes,
  };
}
