import { describe, expect, it } from "vitest";
import { createPublishEnvironment } from "../runPublishCommand.ts";

describe("createPublishEnvironment", () => {
  it("keeps the person's settings, but no other target", () => {
    const env = {
      HOME: "/home/me",
      GIT_AUTHOR_NAME: "Me",
      GH_TOKEN: "token",
      GIT_DIR: "/elsewhere/.git",
      GIT_INDEX_FILE: "/elsewhere/index",
      GIT_LITERAL_PATHSPECS: "1",
      GH_REPO: "other/repository",
      GH_HOST: "github.example.test",
      UNSET: undefined,
    };
    expect(createPublishEnvironment({ env, isInteractive: true })).toEqual({
      HOME: "/home/me",
      GIT_AUTHOR_NAME: "Me",
      GH_TOKEN: "token",
      GH_HOST: "github.com",
    });
  });

  it("lets nothing wait for an answer without a terminal", () => {
    expect(createPublishEnvironment({ env: {}, isInteractive: false })).toEqual(
      {
        GH_HOST: "github.com",
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
      },
    );
  });
});
