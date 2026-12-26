import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { createRows } from "../../__tests__/buildRecordTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import { createDeliveryContext } from "../../runStep/__tests__/runStepTestHelpers.ts";
import type { DeliveryContext } from "../../runStep/runStep.types.ts";
import { createLockFixture } from "../../store/workspaceLockHelpers/__tests__/workspaceLockTestHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { acceptChanges } from "./acceptChanges.ts";
import type { DeliveryTerminal } from "../runDelivery.types.ts";

afterEach(cleanupCheckpointTestFixtures);

/** Creates a build that stopped after it saved its two files. */
async function _createStoppedBuild(
  overrides: Readonly<Partial<BuildRecord>> = {},
): Promise<{
  context: DeliveryContext;
  /** Everything that was reported so far, one line each. */
  readReport: () => string;
  write: (path: string, content: string) => Promise<void>;
}> {
  const { scope } = await createLockFixture();
  const write = async (path: string, content: string): Promise<void> => {
    await mkdir(join(scope.cwd, "src"), { recursive: true });
    await writeFile(join(scope.cwd, path), content);
  };
  await write("src/date.ts", "return null\n");
  await write("src/old.ts", "old\n");
  const report = vi.fn();
  const context = {
    ...(await createDeliveryContext({ scope, entry: "main.ts" })),
    report,
  };
  const savedTree = await captureTreeState({ scope });
  await context.save((record) => {
    return {
      ...record,
      state: "stopped",
      stop: { stage: "T2", reason: "Red.", fix: "Go on.", failingIds: [] },
      savedTree,
      isTreeSaved: true,
      ...overrides,
    };
  });
  return {
    context,
    readReport: () => {
      return report.mock.calls.flat().join("\n");
    },
    write,
  };
}

/** Creates a terminal on which a person picks one position, or cancels. */
function _createTerminal(answer: number | undefined): {
  select: Mock<DeliveryTerminal["select"]>;
} {
  return {
    select: vi.fn<DeliveryTerminal["select"]>(async () => {
      return answer;
    }),
  };
}

describe("acceptChanges", () => {
  it("asks nothing when no file changed, even after a crash", async () => {
    const { context } = await _createStoppedBuild({ isTreeSaved: false });
    const terminal = _createTerminal(0);

    await expect(
      acceptChanges({ context, isAcceptingChanges: false, terminal }),
    ).resolves.toBe("unchanged");
    expect(terminal.select).not.toHaveBeenCalled();
    expect(context.getBuild().record).toMatchObject({
      isTreeSaved: true,
      handEdits: [],
    });
  });

  it.each([
    ["without a terminal", undefined],
    ["on the first answer", _createTerminal(0)],
    ["when nothing is chosen", _createTerminal(undefined)],
  ])("changes nothing %s", async (_name, terminal) => {
    const { context, readReport, write } = await _createStoppedBuild();
    await write("src/date.ts", "fixed\n");
    await write("src/new\u001b[31m.ts", "new\n");
    await rm(join(context.scope.cwd, "src/old.ts"));
    const before = context.getBuild();

    await expect(
      acceptChanges({ context, isAcceptingChanges: false, terminal }),
    ).resolves.toBe("refused");
    expect(context.getBuild()).toBe(before);
    expect(readReport()).toMatch(/changed src\/date\.ts/);
    expect(readReport()).toMatch(/deleted src\/old\.ts/);
    expect(readReport()).toContain("added src/new\\x1b[31m.ts");
  });

  it("offers to stop first and records what the person accepts", async () => {
    const { context, write } = await _createStoppedBuild({
      finalRows: createRows({ dates: 0 }),
      handoffSha256: "a".repeat(64),
    });
    await write("src/date.ts", "fixed\n");
    const terminal = _createTerminal(1);

    await expect(
      acceptChanges({ context, isAcceptingChanges: false, terminal }),
    ).resolves.toBe("accepted");
    expect(terminal.select.mock.calls[0]?.[0].options).toEqual([
      "Stop here",
      "Accept these changes",
    ]);
    const { record } = context.getBuild();
    expect(record).toMatchObject({
      state: "running",
      isTreeSaved: true,
      isRerunDue: true,
      savedTree: await captureTreeState({ scope: context.scope }),
      handEdits: [
        {
          source: "hand",
          changes: [{ path: "src/date.ts", change: "changed" }],
        },
      ],
    });
    // These described the files from before the change.
    expect(record.finalRows).toBeUndefined();
    expect(record.handoffSha256).toBeUndefined();
    expect(record.stop).toBeUndefined();
  });

  it("does not claim to know who changed files after a crash", async () => {
    const { context, readReport, write } = await _createStoppedBuild({
      isTreeSaved: false,
    });
    await write("src/date.ts", "half done\n");

    await expect(
      acceptChanges({ context, isAcceptingChanges: true }),
    ).resolves.toBe("accepted");
    expect(readReport()).toMatch(/unknown source/);
    expect(context.getBuild().record.handEdits).toMatchObject([
      { source: "unknown" },
    ]);
  });
});
