import { describe, expect, it } from "vitest";
import {
  parseGitHubRepository,
  removeCredentials,
} from "./gitHubAddressHelpers.ts";

describe("parseGitHubRepository", () => {
  it.each([
    ["https://github.com/acme/demo.git", "acme/demo"],
    ["https://github.com/acme/demo", "acme/demo"],
    ["https://github.com/acme/demo/", "acme/demo"],
    ["https://me:token@github.com/acme/demo.git", "acme/demo"],
    ["https://GitHub.com/acme/de.mo_1", "acme/de.mo_1"],
    ["ssh://git@github.com/acme/demo.git", "acme/demo"],
    ["ssh://git@github.com:22/acme/demo.git", "acme/demo"],
    ["git@github.com:acme/demo.git", "acme/demo"],
    ["git@github.com:/acme/demo.git", "acme/demo"],
    ["https://gitlab.com/acme/demo.git", undefined],
    ["https://github.com.evil.test/acme/demo", undefined],
    ["https://evil.test/github.com/acme/demo", undefined],
    ["https://github.com@evil.test/acme/demo", undefined],
    ["https://github.com/acme", undefined],
    ["https://github.com/acme/demo/tree/main", undefined],
    ["https://github.com/acme/..", undefined],
    ["https://github.com/-acme/demo", undefined],
    ["/srv/github.com/acme/demo.git", undefined],
    ["", undefined],
  ])("reads %j as %s", (address, repository) => {
    expect(parseGitHubRepository(address)).toBe(repository);
  });
});

describe("removeCredentials", () => {
  it.each([
    ["https://me:token@example.test/a.git", "https://example.test/a.git"],
    ["https://token@example.test/a", "https://example.test/a"],
    ["https://me:p@ss@example.test/a", "https://example.test/a"],
    ["ssh://git@example.test/a", "ssh://example.test/a"],
    ["git@example.test:a", "git@example.test:a"],
    ["/srv/a@b.git", "/srv/a@b.git"],
    ["https://example.test/a@b", "https://example.test/a@b"],
  ])("cleans %j to %s", (address, cleaned) => {
    expect(removeCredentials(address)).toBe(cleaned);
  });
});
