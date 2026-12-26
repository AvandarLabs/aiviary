import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCheckpointGit } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createPlanHarness } from "../../../planning/store/__tests__/storeTestHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { readGitPins } from "../../gitState/gitStateHelpers/gitStateHelpers.ts";
import type { GitPins } from "../../records/delivery.types.ts";

/** A real repository and a person whose Git ignores logs everywhere. */
export type GitHarness = {
  root: string;
  cwd: string;
  scope: WorkspaceScope;
  /** The person's environment, with a private global Git configuration. */
  env: Record<string, string>;
  git: (...args: string[]) => Promise<string>;
  /** Reads Git with the person's settings. */
  readPins: (scope?: WorkspaceScope) => Promise<GitPins>;
  /** Captures a folder of the repository as the workspace. */
  createScope: (folder: string) => Promise<WorkspaceScope>;
};

/** Creates a repository with one commit, which holds `src/date.ts`. */
export async function createGitHarness(): Promise<GitHarness> {
  const { root, cwd, scope } = await createPlanHarness({ git: true });
  const ignorePath = join(root, "person-ignore");
  const configPath = join(root, "person-gitconfig");
  await writeFile(ignorePath, "*.log\n");
  await writeFile(configPath, `[core]\n\texcludesFile = ${ignorePath}\n`);
  const env = {
    PATH: process.env["PATH"] ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: configPath,
  };
  return {
    root,
    cwd,
    scope,
    env,
    git: (...args) => {
      return runCheckpointGit({ repositoryDirectory: cwd, args });
    },
    readPins: async (pinnedScope = scope) => {
      const pins = await readGitPins({ scope: pinnedScope, personEnv: env });
      if (pins === undefined) {
        throw new Error("The fixture is not a repository.");
      }
      return pins;
    },
    createScope: (folder) => {
      return createPlanningScope({
        cwd: join(cwd, folder),
        home: join(root, "magpie-home"),
        create: false,
      });
    },
  };
}
