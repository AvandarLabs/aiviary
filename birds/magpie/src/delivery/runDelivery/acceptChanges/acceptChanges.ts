import { escapeForDisplay } from "../../../guards/safety/safetyConfirmHelpers.ts";
import type {
  HandEdit,
  TreeChange,
  TreeState,
} from "../../records/delivery.types.ts";
import type { DeliveryContext } from "../../runStep/runStep.types.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../../treeState/treeStateHelpers.ts";
import type { DeliveryTerminal } from "../runDelivery.types.ts";

/** Stopping comes first, so that a stray Enter accepts nothing. */
const _ANSWERS = ["Stop here", "Accept these changes"] as const;

type AcceptChangesOptions = {
  context: DeliveryContext;
  /** Whether the command itself accepts them, so nobody has to be asked. */
  isAcceptingChanges: boolean;
  /** Missing if there is no terminal to ask on. */
  terminal?: DeliveryTerminal;
};

/** Returns the files that the build saved last. */
function _getSavedFiles(context: DeliveryContext): TreeState {
  const { buildId, savedTree, startTree } = context.getBuild().record;
  const files = savedTree ?? startTree;
  if (files === undefined) {
    throw new Error(`Build ${buildId} has not saved any files to compare.`);
  }
  return files;
}

/** Lists every changed path, because a person is about to accept them all. */
function _reportChanges(
  options: Readonly<{
    context: DeliveryContext;
    edit: Readonly<Pick<HandEdit, "source" | "changes">>;
  }>,
): void {
  const { context, edit } = options;
  const { buildId } = context.getBuild().record;
  context.report(
    edit.source === "hand"
      ? `Files that changed since build ${buildId} stopped:`
      : `Files that changed since build ${buildId} last saved them, from an unknown source. It can be the build itself, or a person:`,
  );
  edit.changes.forEach(({ change, path }) => {
    context.report(`  ${change} ${escapeForDisplay(path)}`);
  });
}

/** Asks on the terminal. Anything but the second answer accepts nothing. */
async function _askToAccept(
  options: Readonly<AcceptChangesOptions>,
): Promise<boolean> {
  const { context, terminal } = options;
  const answerIndex = await terminal?.select({
    question: "Go on with these changes?",
    options: _ANSWERS,
    signal: context.signal,
  });
  return _ANSWERS[answerIndex ?? 0] === "Accept these changes";
}

/**
 * Saves accepted changes and sets the build to `running`.
 *
 * One save drops everything that described the older files, so that a crash
 * cannot leave a `ready` build with results that no longer hold.
 */
async function _saveAcceptedChanges(
  options: Readonly<{
    context: DeliveryContext;
    source: HandEdit["source"];
    changes: readonly TreeChange[];
    files: TreeState;
  }>,
): Promise<void> {
  const { context, source, changes, files } = options;
  const acceptedAt = new Date().toISOString();
  await context.save((record) => {
    return {
      ...record,
      state: "running",
      stop: undefined,
      handEdits: [
        ...record.handEdits,
        { acceptedAt, source, changes: [...changes] },
      ],
      savedTree: files,
      isTreeSaved: true,
      isRerunDue: true,
      finalRows: undefined,
      offer: undefined,
      handoffSha256: undefined,
    };
  });
}

/**
 * Compares the files with those that the build saved last, and has a person
 * accept any difference.
 *
 * `refused` changes nothing. A file that changes again after this scan stops
 * the next step, so nothing goes on without having been listed. If nobody
 * recorded the last files, for example after a crash, the source is `unknown`.
 */
export async function acceptChanges(
  options: Readonly<AcceptChangesOptions>,
): Promise<"unchanged" | "accepted" | "refused"> {
  const { context, isAcceptingChanges } = options;
  const { isTreeSaved } = context.getBuild().record;
  const savedFiles = _getSavedFiles(context);
  const files = await captureTreeState({
    scope: context.scope,
    retained: savedFiles,
  });
  const changes = diffTreeStates({ before: savedFiles, after: files });
  if (changes.length === 0) {
    if (!isTreeSaved) {
      await context.save((record) => {
        return { ...record, savedTree: files, isTreeSaved: true };
      });
    }
    return "unchanged";
  }
  const source = isTreeSaved ? "hand" : "unknown";
  _reportChanges({ context, edit: { source, changes } });
  if (!isAcceptingChanges && !(await _askToAccept(options))) {
    return "refused";
  }
  await _saveAcceptedChanges({ context, source, changes, files });
  return "accepted";
}
