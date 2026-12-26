/** One valid `magpie --magpie-build` command. */
export type DeliveryRequest =
  | { kind: "help" }
  | { kind: "version" }
  | {
      kind: "new";
      planId: string;
      /** Branch that a pull request would merge into. */
      base?: string;
      /** Git remote that a pull request would push to. */
      remote?: string;
      isNonInteractive: boolean;
    }
  | {
      kind: "resume";
      buildId: string;
      base?: string;
      remote?: string;
      isAcceptingChanges: boolean;
      isNonInteractive: boolean;
    }
  | { kind: "status" | "close"; buildId: string }
  | {
      kind: "open-pr";
      buildId: string;
      handoffSha256: string;
      isNonInteractive: boolean;
    };
