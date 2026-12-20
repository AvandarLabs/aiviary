import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runOuter, verifyOuterJobConfig } from "../outer.ts";
import {
  COMPOSE_YAML_PATH,
  createFakeTaskDir,
  createOuterTempRoot,
  firstOuterSlot,
  JOB_YAML_PATH,
  REPO_ROOT,
} from "./outerTestHelpers.ts";

describe("outer Harbor config rejection and symlink guards", () => {
  it("rejects retries, extra instructions, unsafe compose, and symlinked jobs", async () => {
    const tempRoot = await createOuterTempRoot();
    try {
      const badRetries = join(tempRoot, "job-retries.yaml");
      await writeFile(
        badRetries,
        stringifyYaml({
          schema_version: 2,
          n_samples: 1,
          n_concurrent_trials: 1,
          timeout_multiplier: 1,
          retry: { max_retries: 2 },
          environment: {
            type: "docker",
            force_build: false,
            extra_docker_compose: ["./compose.yaml"],
          },
          verifier: { disable: false },
        }),
      );
      await expect(
        verifyOuterJobConfig({
          jobConfigPath: badRetries,
          composePath: COMPOSE_YAML_PATH,
        }),
      ).rejects.toThrow();

      const badExtraInstr = join(tempRoot, "job-extra-instr.yaml");
      await writeFile(
        badExtraInstr,
        stringifyYaml({
          schema_version: 2,
          n_samples: 1,
          n_concurrent_trials: 1,
          timeout_multiplier: 1,
          retry: { max_retries: 0 },
          extra_instructions: ["Be extra careful."],
          environment: {
            type: "docker",
            force_build: false,
            extra_docker_compose: ["./compose.yaml"],
          },
          verifier: { disable: false },
        }),
      );
      await expect(
        verifyOuterJobConfig({
          jobConfigPath: badExtraInstr,
          composePath: COMPOSE_YAML_PATH,
        }),
      ).rejects.toThrow();

      const badCompose = join(tempRoot, "compose-bad.yaml");
      await writeFile(
        badCompose,
        stringifyYaml({
          services: {
            main: {
              image: `task@sha256:${"a".repeat(64)}`,
              pull_policy: "always",
              network_mode: "bridge",
              user: "0:0",
              working_dir: "/app",
              privileged: false,
              cap_drop: ["ALL"],
              security_opt: ["no-new-privileges:true"],
            },
          },
        }),
      );
      await expect(
        verifyOuterJobConfig({
          jobConfigPath: JOB_YAML_PATH,
          composePath: badCompose,
        }),
      ).rejects.toThrow();

      const baseComposeObj = parseYaml(
        await readFile(COMPOSE_YAML_PATH, "utf8"),
      ) as {
        services: {
          main: {
            volumes: Array<{
              type: string;
              source: string;
              target: string;
              read_only?: boolean;
            }>;
          };
          loopback: Record<string, unknown>;
          forwarder: Record<string, unknown>;
        };
        volumes: Record<string, unknown>;
      };
      const makeJobForCompose = async (name: string, composeFile: string) => {
        const jobDoc = parseYaml(await readFile(JOB_YAML_PATH, "utf8")) as {
          environment: { extra_docker_compose: string[] };
        };
        const outJob = join(tempRoot, name);
        await writeFile(
          outJob,
          stringifyYaml({
            ...jobDoc,
            environment: {
              ...jobDoc.environment,
              extra_docker_compose: [composeFile],
            },
          }),
        );
        return outJob;
      };

      const writableBinCompose = join(tempRoot, "compose-writable-bin.yaml");
      await writeFile(
        writableBinCompose,
        stringifyYaml({
          ...baseComposeObj,
          services: {
            ...baseComposeObj.services,
            main: {
              ...baseComposeObj.services.main,
              volumes: baseComposeObj.services.main.volumes.map((volume) => {
                return volume.target === "/opt/m2/bin"
                  ? { ...volume, read_only: false }
                  : volume;
              }),
            },
          },
        }),
      );
      await expect(
        verifyOuterJobConfig({
          jobConfigPath: await makeJobForCompose(
            "job-writable-bin.yaml",
            writableBinCompose,
          ),
          composePath: writableBinCompose,
        }),
      ).rejects.toThrow(/isolation/i);

      const mainRelayCompose = join(tempRoot, "compose-main-relay.yaml");
      await writeFile(
        mainRelayCompose,
        stringifyYaml({
          ...baseComposeObj,
          services: {
            ...baseComposeObj.services,
            main: {
              ...baseComposeObj.services.main,
              volumes: [
                ...baseComposeObj.services.main.volumes,
                {
                  type: "volume",
                  source: "slot_relay",
                  target: "/run/m2/relay",
                },
              ],
            },
          },
        }),
      );
      await expect(
        verifyOuterJobConfig({
          jobConfigPath: await makeJobForCompose(
            "job-main-relay.yaml",
            mainRelayCompose,
          ),
          composePath: mainRelayCompose,
        }),
      ).rejects.toThrow(/isolation/i);

      const realJobs = join(tempRoot, "real-jobs");
      const linkedJobs = join(tempRoot, "linked-jobs");
      await mkdir(realJobs, { mode: 0o700 });
      await symlink(realJobs, linkedJobs);
      const { taskDir } = await createFakeTaskDir(
        tempRoot,
        "constraints-scheduling",
      );
      await expect(
        runOuter({
          slot: firstOuterSlot(),
          taskDir,
          jobs: linkedJobs,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
