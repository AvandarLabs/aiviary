import { execFile } from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../../barePi/barePi.ts";
import { probeLaunch } from "../../launchProbe/launchProbe.ts";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));

/** Absolute repository root resolved from baseline `__tests__`. */
export const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");

/** Canonical container package directory substituted during wire checks. */
export const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

/** Relative paths of the five sealed baseline JSON artifacts. */
export const SEALED_MANIFEST_PATHS = [
  "birds/magpie-legacy/baseline.v1.json",
  "evals/magpie/bare-pi.v1.json",
  "evals/magpie/comparison.v1.json",
  "evals/magpie/goldens/bare-pi.v1.json",
  "evals/magpie/goldens/magpie-legacy.v1.json",
] as const;

/** Shape of an OpenAI-compatible chat-completion request captured in tests. */
export type ChatRequest = {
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

/**
 * Creates an isolated workspace copy with real internal paths for baseline
 * mutation tests.
 *
 * @returns Canonical path to the temporary workspace root.
 */
export async function createWorkspaceCopy(): Promise<string> {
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

/**
 * Runs one isolated arm via `probeLaunch` and returns its first chat request.
 *
 * @param options Arm label, working directory, bird home, and repo root.
 * @returns Captured request body, child argv, and staged `PI_PACKAGE_DIR`.
 */
export async function captureArmWire(options: {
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
  const baseEnv =
    label === "magpie"
      ? {
          ...buildSterileArmEnv({ arm: "bare-pi", home: EVAL_HOME_DIR }),
          MAGPIE_HOME: home,
        }
      : buildSterileArmEnv({ arm: label, home });
  const probe = await probeLaunch({
    entry,
    args: label === "bare-pi" ? [] : ["--mode", "json", "--print"],
    cwd,
    env: { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] },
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

/**
 * Temporarily replaces a file's bytes, runs `check`, then restores the file.
 *
 * @param filePath Target file path to mutate.
 * @param mutate Function producing mutated file bytes.
 * @param check Async assertion callback executed while mutated.
 */
export async function withFileMutation(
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

/**
 * Rewrites declared host paths to canonical container paths in a request.
 *
 * @param options Captured request, host `packageDir`, and host `cwd`.
 * @returns Cloned request with canonical container paths.
 */
export function toCanonicalRequest(options: {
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

/**
 * Normalizes current vs legacy child argv for initial parity comparison.
 *
 * @param options Captured child argv, bird home, and bird name.
 * @returns Normalized argv array.
 */
export function normalizeParityArgv(options: {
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
