import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Puts a shell script in front of the real `git` and returns the environment
 * that finds it. The real `git` runs after the script unless it exits.
 */
export async function writeFakeGit(
  options: Readonly<{ root: string; script: string }>,
): Promise<Record<string, string>> {
  const binDirectory = join(options.root, "bin");
  await mkdir(binDirectory);
  const gitPath = join(binDirectory, "git");
  await writeFile(
    gitPath,
    `#!/bin/sh\n${options.script}\nPATH="\${PATH#*:}" exec git "$@"\n`,
  );
  await chmod(gitPath, 0o755);
  return { PATH: `${binDirectory}:${process.env["PATH"] ?? ""}` };
}
