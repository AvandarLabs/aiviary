import { join } from "node:path";
import type { z } from "zod";
import { readCanonicalRegularFile, verifyPinnedFile } from "./stageManifest.ts";
import {
  type DockerStageInspector,
  type PINNED_IMAGE_SCHEMA,
  REPLAY_MANIFEST_SCHEMA,
  REQUIRED_VERIFIER_WHEELS,
  type StageManifest,
} from "./stageTypes.ts";

const REPLAY_CONTAINER_ROOT = "/run/m2/verifier-replay" as const;

/** Options accepted by `verifyStagedImage`. */
export type VerifyStagedImageOptions = {
  inputsDir: string;
  pinned: Readonly<z.infer<typeof PINNED_IMAGE_SCHEMA>>;
  expectedPlatform: string;
  inspector: Readonly<DockerStageInspector>;
  label: string;
};

/** Verifies one staged Docker image matches pinned ID, digest, and layers. */
export async function verifyStagedImage(
  options: Readonly<VerifyStagedImageOptions>,
): Promise<void> {
  await verifyPinnedFile(
    options.inputsDir,
    options.pinned.archivePath,
    options.pinned.archiveSha256,
    `${options.label} archive`,
  );
  const actual = await options.inspector.inspectImage(options.pinned.imageId);
  if (actual.platform !== options.expectedPlatform) {
    throw new Error(
      `${options.label} platform mismatch: expected ${options.expectedPlatform}, got ${actual.platform}.`,
    );
  }
  if (
    actual.imageId !== options.pinned.imageId ||
    actual.digest !== options.pinned.platformDigest
  ) {
    throw new Error(`${options.label} image is stale or digest mismatched.`);
  }
  const hasSameLayers =
    actual.layers.length === options.pinned.layers.length &&
    actual.layers.every((layer, index) => {
      return layer === options.pinned.layers[index];
    });
  if (!hasSameLayers) {
    throw new Error(`${options.label} transitive image layers drifted.`);
  }
}

/** Collects optional pinned shared libraries alongside Linux node binary. */
function _collectRuntimeSharedLibFiles(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, string, string]> {
  return (manifest.runtime.nodeSharedLibs ?? []).map((entry) => {
    return [
      entry.file,
      entry.sha256,
      `runtime shared lib ${entry.file}`,
    ] as const;
  });
}

/** Collects optional per-codename apt curl and Packages index pins. */
function _collectAptByCodenameFiles(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, string, string]> {
  const byCodename = manifest.verifierDeps.aptReposByCodename;
  if (byCodename === undefined) {
    return [];
  }
  return Object.entries(byCodename).flatMap(([codename, repo]) => {
    return [
      [repo.aptCurl.file, repo.aptCurl.sha256, `apt curl (${codename})`],
      [
        repo.aptPackagesIndex.file,
        repo.aptPackagesIndex.sha256,
        `apt Packages index (${codename})`,
      ],
    ] as const;
  });
}

/** Collects pinned file checksum tuples for uv tools and verifier deps. */
function _collectPinnedDepFiles(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, string, string]> {
  return [
    [manifest.uvTools.smevals.file, manifest.uvTools.smevals.sha256, "smevals"],
    [manifest.uvTools.harbor.file, manifest.uvTools.harbor.sha256, "harbor"],
    [
      manifest.verifierDeps.aptCurl.file,
      manifest.verifierDeps.aptCurl.sha256,
      "apt curl",
    ],
    [
      manifest.verifierDeps.aptPackagesIndex.file,
      manifest.verifierDeps.aptPackagesIndex.sha256,
      "apt Packages index",
    ],
    ..._collectRuntimeSharedLibFiles(manifest),
    ..._collectAptByCodenameFiles(manifest),
    [
      manifest.verifierDeps.uvInstaller.file,
      manifest.verifierDeps.uvInstaller.sha256,
      "uv installer",
    ],
    [
      manifest.verifierDeps.uvDistribution.file,
      manifest.verifierDeps.uvDistribution.sha256,
      "uv distribution",
    ],
    [
      manifest.verifierDeps.pythonArchive.file,
      manifest.verifierDeps.pythonArchive.sha256,
      "Python 3.13",
    ],
    ...REQUIRED_VERIFIER_WHEELS.map((wheel) => {
      const entry = manifest.verifierDeps.wheels[wheel.name];
      return [entry.file, entry.sha256, `wheel ${wheel.name}`] as const;
    }),
  ];
}

/** Maps a `verifier/...` staged path to its in-container replay path. */
function _expectedReplayContainerPath(
  stagedRelativePath: string,
  label: string,
): string {
  if (
    !stagedRelativePath.startsWith("verifier/") ||
    stagedRelativePath.includes("\\") ||
    stagedRelativePath.split("/").includes("..")
  ) {
    throw new Error(`Invalid verifier asset path for ${label}.`);
  }
  return `${REPLAY_CONTAINER_ROOT}/${stagedRelativePath.slice("verifier/".length)}`;
}

/** Builds expected URL map for `$INPUTS/verifier/replay-manifest.json`. */
function _buildExpectedReplayUrls(
  manifest: Readonly<StageManifest>,
): ReadonlyArray<readonly [string, { path: string; sha256: string }]> {
  const { uvInstaller, uvDistribution } = manifest.verifierDeps;
  return [
    [
      uvInstaller.url,
      {
        path: _expectedReplayContainerPath(uvInstaller.file, "uvInstaller"),
        sha256: uvInstaller.sha256,
      },
    ],
    [
      uvDistribution.url,
      {
        path: _expectedReplayContainerPath(
          uvDistribution.file,
          "uvDistribution",
        ),
        sha256: uvDistribution.sha256,
      },
    ],
  ];
}

/** Verifies `$INPUTS/verifier/replay-manifest.json` against pinned uv URLs. */
async function _verifyReplayManifest(
  inputsDir: string,
  manifest: Readonly<StageManifest>,
): Promise<void> {
  const replayPath = join(inputsDir, "verifier", "replay-manifest.json");
  const bytes = await readCanonicalRegularFile(
    replayPath,
    "verifier/replay-manifest.json",
  );
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(bytes.toString("utf8"));
  } catch (error: unknown) {
    throw new Error("verifier/replay-manifest.json is not valid JSON.", {
      cause: error,
    });
  }
  const parsed = REPLAY_MANIFEST_SCHEMA.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(
      "verifier/replay-manifest.json failed strict schema validation.",
    );
  }
  const expectedEntries = _buildExpectedReplayUrls(manifest);
  const actualUrls = Object.keys(parsed.data.urls);
  const allMatch =
    actualUrls.length === expectedEntries.length &&
    expectedEntries.every(([url, expected]) => {
      const actual = parsed.data.urls[url];
      return (
        actual !== undefined &&
        actual.path === expected.path &&
        actual.sha256 === expected.sha256
      );
    });
  if (!allMatch) {
    throw new Error(
      "verifier/replay-manifest.json does not match staged uvInstaller/uvDistribution pins.",
    );
  }
}

/** Verifies all staged runtime, uv tool caches, and offline verifier wheels. */
export async function verifyStagedDependencies(
  inputsDir: string,
  manifest: Readonly<StageManifest>,
  inspector: Readonly<DockerStageInspector>,
): Promise<void> {
  await Promise.all([
    verifyPinnedFile(
      inputsDir,
      manifest.runtime.nodeBinaryPath,
      manifest.runtime.nodeBinarySha256,
      "Linux node binary",
    ),
    verifyPinnedFile(
      inputsDir,
      manifest.runtime.workspaceArchivePath,
      manifest.runtime.workspaceArchiveSha256,
      "Linux workspace archive",
    ),
    _verifyReplayManifest(inputsDir, manifest),
  ]);
  const depFiles = _collectPinnedDepFiles(manifest);
  await Promise.all(
    depFiles.map(([file, hash, label]) => {
      return verifyPinnedFile(inputsDir, file, hash, label);
    }),
  );
  await Promise.all([
    verifyStagedImage({
      inputsDir,
      pinned: manifest.runtime.innerImage,
      expectedPlatform: manifest.platform,
      inspector,
      label: "inner image",
    }),
    verifyStagedImage({
      inputsDir,
      pinned: manifest.runtime.supervisorImage,
      expectedPlatform: manifest.platform,
      inspector,
      label: "supervisor image",
    }),
  ]);
}
