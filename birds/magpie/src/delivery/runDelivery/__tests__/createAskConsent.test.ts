import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAskConsent } from "../createAskConsent.ts";

const _QUESTION = {
  title: "Magpie confirm: recursive delete",
  message: "Allow recursive delete on:\nrm -rf old",
};

/** Replaces the terminal's input, and collects what is printed. */
function _createTerminal(): {
  input: PassThrough;
  readOutput: () => string;
  waitForMenu: () => Promise<void>;
} {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode: () => {
      return input;
    },
  });
  vi.spyOn(process, "stdin", "get").mockReturnValue(
    input as unknown as typeof process.stdin,
  );
  const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
  return {
    input,
    readOutput: () => {
      return [...written.mock.calls, ...logged.mock.calls].join("\n");
    },
    waitForMenu: async () => {
      await vi.waitFor(() => {
        expect(input.listenerCount("keypress")).toBe(1);
      });
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createAskConsent", () => {
  it("refuses without a terminal and names the command", async () => {
    const { input, readOutput } = _createTerminal();
    const answer = await createAskConsent({ isInteractive: false })({
      ..._QUESTION,
      signal: new AbortController().signal,
    });
    expect(answer).toBe(false);
    expect(readOutput()).toContain("rm -rf old");
    expect(input.listenerCount("keypress")).toBe(0);
  });

  it("refuses on Enter and allows only an explicit choice", async () => {
    const { input, waitForMenu, readOutput } = _createTerminal();
    const askConsent = createAskConsent({ isInteractive: true });
    const { signal } = new AbortController();

    const firstAnswer = askConsent({ ..._QUESTION, signal });
    await waitForMenu();
    expect(readOutput()).toContain("rm -rf old");
    input.write("\r");
    expect(await firstAnswer).toBe(false);

    const secondAnswer = askConsent({ ..._QUESTION, signal });
    await waitForMenu();
    input.write("\u001b[B");
    input.write("\r");
    expect(await secondAnswer).toBe(true);
  });

  it("takes a withdrawn question off the terminal", async () => {
    const { input, waitForMenu } = _createTerminal();
    const askConsent = createAskConsent({ isInteractive: true });
    const controller = new AbortController();
    const withdrawn = askConsent({ ..._QUESTION, signal: controller.signal });
    await waitForMenu();
    controller.abort();
    await expect(withdrawn).rejects.toThrow();
    expect(input.listenerCount("keypress")).toBe(0);
  });
});
