import { describe, expect, it } from "vitest";
import { createPersonGitEnvironment } from "../createPersonGitEnvironment.ts";

describe("createPersonGitEnvironment", () => {
  it("keeps the person's settings but no other repository or prompt", () => {
    const environment = createPersonGitEnvironment({
      HOME: "/home/me",
      GIT_CONFIG_GLOBAL: "/home/me/other-config",
      GIT_CONFIG_COUNT: "1",
      GIT_DIR: "/elsewhere/.git",
      GIT_INDEX_FILE: "/elsewhere/index",
      GIT_TRACE: "1",
      GIT_TRACE2_EVENT: "/tmp/trace",
      GIT_TERMINAL_PROMPT: "1",
      LC_ALL: "de_DE.UTF-8",
      UNSET: undefined,
    });
    expect(environment).toEqual({
      HOME: "/home/me",
      GIT_CONFIG_GLOBAL: "/home/me/other-config",
      GIT_CONFIG_COUNT: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
      LANG: "C",
    });
  });
});
