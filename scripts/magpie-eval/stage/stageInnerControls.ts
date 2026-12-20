import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { loadAllFixtures, stagePublicFixture } from "../fixtures/fixtures.ts";
import {
  gradeFixture,
  inspectLocalDirectoryTree,
  snapshotFixture,
} from "../innerGrade/innerGrade.ts";
import type { L1ControlVerdict } from "./stageTypes.ts";

const execFileAsync = promisify(execFile);

type RunOneInnerControlOptions = {
  repoRoot: string;
  workRoot: string;
  imageDigest: string;
  nodeBinDirHost: string;
  fixture: Awaited<ReturnType<typeof loadAllFixtures>>[number];
  applyReference: boolean;
};

/** Runs one buggy or reference inner grading control inside `innerImage`. */
async function _runOneInnerControl(
  options: Readonly<RunOneInnerControlOptions>,
) {
  const { fixture, applyReference } = options;
  const label = applyReference ? "pos" : "neg";
  const containerDir = join(options.workRoot, `${fixture.id}-${label}-ctr`);
  const runDir = join(options.workRoot, `${fixture.id}-${label}-run`);
  await mkdir(runDir, { mode: 0o700 });
  await stagePublicFixture({ fixture, destination: containerDir });
  if (applyReference) {
    const target = join(containerDir, ...fixture.allowedPath.split("/"));
    await writeFile(target, await readFile(fixture.referencePath), {
      mode: 0o644,
    });
    await chmod(target, 0o644);
  }
  await snapshotFixture({
    id: fixture.id,
    containerId: `l1-${fixture.id}-${label}`,
    runDir,
    repoRoot: options.repoRoot,
    driver: {
      confirmStopped: async () => {},
      inspectContainerTree: (_id, allowedPath) => {
        return inspectLocalDirectoryTree(containerDir, allowedPath);
      },
    },
  });
  return gradeFixture({
    id: fixture.id,
    runDir,
    imageDigest: options.imageDigest,
    nodeBinDirHost: options.nodeBinDirHost,
    repoRoot: options.repoRoot,
  });
}

/** Runs negative and positive inner controls for one fixture. */
async function _verifyInnerFixturePair(options: {
  repoRoot: string;
  inputsDir: string;
  imageDigest: string;
  workRoot: string;
  nodeBinDirHost: string;
  fixture: Awaited<ReturnType<typeof loadAllFixtures>>[number];
}): Promise<boolean> {
  const [negativeGrade, positiveGrade] = await Promise.all([
    _runOneInnerControl({ ...options, applyReference: false }),
    _runOneInnerControl({ ...options, applyReference: true }),
  ]);
  return (
    negativeGrade.complete &&
    negativeGrade.reward === 0 &&
    positiveGrade.complete &&
    positiveGrade.reward === 1
  );
}

/** Runs default offline inner buggy/reference controls inside `innerImage`. */
export async function runDefaultInnerControls(options: {
  repoRoot: string;
  inputsDir: string;
  imageDigest: string;
}): Promise<L1ControlVerdict> {
  const fixtures = await loadAllFixtures(options.repoRoot);
  const workRoot = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-l1-inner-")),
  );
  const nodeBinDirHost = join(options.inputsDir, "runtime", "bin");
  try {
    const verdicts = await Promise.all(
      fixtures.map((fixture) => {
        return _verifyInnerFixturePair({
          ...options,
          workRoot,
          nodeBinDirHost,
          fixture,
        });
      }),
    );
    return verdicts.every(Boolean)
      ? { ok: true }
      : { ok: false, reason: "grader_failed" };
  } catch {
    return { ok: false, reason: "grader_failed" };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

/** Runs `test_magpie_harbor.py` via the pinned offline Harbor unittest CLI. */
export async function runDefaultHarborAdapterTests(
  repoRoot: string,
  getOfflineUvEnv: () => Promise<Record<string, string>>,
): Promise<L1ControlVerdict> {
  try {
    const env = await getOfflineUvEnv();
    await execFileAsync(
      "uv",
      [
        "run",
        "--offline",
        "--no-project",
        "--with",
        "harbor==0.30.0",
        "python",
        "-B",
        "-m",
        "unittest",
        "discover",
        "-s",
        join(repoRoot, "evals", "magpie", "outer"),
        "-p",
        "test_magpie_harbor.py",
      ],
      { cwd: repoRoot, env },
    );
    return { ok: true };
  } catch {
    return { ok: false, reason: "staging_failed" };
  }
}
