import { authorize } from "../authorize.ts";
import { parseShellActions } from "../parseShellActions/parseShellActions.ts";
import type { Admission, AuthorizeOptions } from "../safety.types.ts";

/**
 * Finds why a build refuses a shell command, or `undefined` if it does not.
 *
 * Only Git writes, code host clients, and publishing count here, and text that
 * may hide one because the parser cannot read it. Every other rule stays with
 * `authorize`.
 */
export function findBuildRefusal(command: string): string | undefined {
  const refusal = parseShellActions({ command, policy: "build" }).find(
    (action) => {
      return action.kind === "build-refused";
    },
  );
  return refusal === undefined
    ? undefined
    : (refusal.reason ?? `Blocked ${refusal.label}.`);
}

/**
 * Authorizes a tool call during a build. A Git write or publishing command is
 * refused before any dialog, so nobody can approve one by accident. Everything
 * else is decided by `authorize`.
 */
export async function authorizeBuildCommand(
  options: Readonly<AuthorizeOptions>,
): Promise<Admission> {
  const { toolName, input } = options.event;
  const command = "command" in input ? input.command : undefined;
  if (toolName !== "bash" || typeof command !== "string") {
    return authorize(options);
  }
  try {
    const reason = findBuildRefusal(command);
    return reason === undefined
      ? await authorize({ ...options, policy: "build" })
      : { block: true, reason };
  } catch {
    return {
      block: true,
      reason: "Blocked: safety authorization failed unexpectedly.",
    };
  }
}
