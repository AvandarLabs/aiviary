import type { Campaign } from "../evidence/schemas.ts";
import type { Fixture } from "../fixtures/fixtures.ts";
import type { Slot } from "../schedule/schedule.ts";

/** Invocation payload passed to an inner Compose command runner. */
export type InnerContainerCommandInvocation = {
  command: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  input?: Buffer;
  signal?: AbortSignal;
};

/** Injectable process execution runner for inner Compose provisioning. */
export type InnerContainerExecRunner = (
  invocation: Readonly<InnerContainerCommandInvocation>,
) => Promise<{ stdout: string; stderr: string }>;

/** Context passed when copying a verified public fixture into `/app`. */
export type SyncFixtureToContainerContext = {
  fixture: Readonly<Fixture>;
  stagedHostDir: string;
  containerId: string;
};

/** Options accepted by `buildInnerComposeEnv`. */
export type BuildInnerComposeEnvOptions = {
  composeHome: string;
  taskImage: string;
  supervisorImage: string;
  stagedRuntime: string;
  stagedNode: string;
  arm: Slot["arm"];
  upstreamOrigin: string;
  relayPort: number;
  relayAuthToken: string;
  dockerHost?: string;
  toolPath?: string;
};

/** Options accepted by `provisionInnerContainer`. */
export type ProvisionInnerContainerOptions = {
  slot: Readonly<Slot>;
  campaign: Readonly<Campaign>;
  stagedCacheDir: string;
  repoRoot: string;
  workRoot: string;
  upstream: URL;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  toolPath?: string;
  signal?: AbortSignal;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
    metadata?: Readonly<{ projectName: string }>,
  ) => void | Promise<void>;
  execCommand?: InnerContainerExecRunner;
};

/** Running isolated inner stack handle from `provisionInnerContainer`. */
export type ProvisionedInnerContainer = {
  containerId: string;
  containerWorkDir: string;
  relayPort: number;
  relayAuthToken: string;
  projectName: string;
  syncFixtureToContainer: (
    context: Readonly<SyncFixtureToContainerContext>,
  ) => Promise<void>;
  cleanup: () => Promise<void>;
};

/** Held ephemeral TCP port and idempotent release callback. */
export type PortReservation = {
  port: number;
  release: () => Promise<void>;
};

/** Options for polling the supervisor relay socket. */
export type WaitForSupervisorSocketOptions = {
  supervisorId: string;
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  deadlineMs: number;
  signal?: AbortSignal;
};

/** Options for polling the task container loopback relay. */
export type WaitForTaskLoopbackOptions = {
  taskId: string;
  env: Readonly<Record<string, string>>;
  execCommand: InnerContainerExecRunner;
  deadlineMs: number;
  signal?: AbortSignal;
};

/** Options for creating an idempotent Compose teardown callback. */
export type CreateInnerCleanupOptions = {
  composeBaseArgs: readonly string[];
  env: Readonly<Record<string, string>>;
  composeHome: string;
  execCommand: InnerContainerExecRunner;
};

/** Options for assembling Compose base args and sterile environment. */
export type ComposeArgsAndEnvOptions = {
  provisionOptions: Readonly<ProvisionInnerContainerOptions>;
  realRepo: string;
  composeHome: string;
  overridePath: string;
  projectName: string;
  relayPort: number;
  relayAuthToken: string;
  dockerHost?: string;
};

/** Prepared Compose paths, port hold, sterile env, and cleanup callback. */
export type InnerComposeSetupContext = {
  realWork: string;
  relayPort: number;
  releasePortReservation: () => Promise<void>;
  relayAuthToken: string;
  projectName: string;
  composeBaseArgs: string[];
  env: Record<string, string>;
  cleanup: () => Promise<void>;
};

/** Inputs for assembling `InnerComposeSetupContext`. */
export type AssembleInnerComposeContextOptions = {
  provisionOptions: Readonly<ProvisionInnerContainerOptions>;
  realRepo: string;
  realWork: string;
  composeHome: string;
  overridePath: string;
  portHold: Readonly<PortReservation>;
  dockerHost?: string;
  execCommand: InnerContainerExecRunner;
};
