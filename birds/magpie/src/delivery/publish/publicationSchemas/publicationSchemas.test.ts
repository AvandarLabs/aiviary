import { describe, expect, it } from "vitest";
import {
  PUBLICATION_SCHEMA,
  PULL_REQUEST_URL_SCHEMA,
} from "./publicationSchemas.ts";

const _FIRST_ACTION = {
  version: 1,
  handoffSha256: "a".repeat(64),
  otherEntriesSha256: "b".repeat(64),
  branch: "done",
};
const _COMMIT = { status: "done", sha: "c".repeat(40) };

describe("PUBLICATION_SCHEMA", () => {
  it.each([
    [{ branch: "started" }],
    [{ commit: { status: "started" } }],
    [{ commit: _COMMIT, push: "started" }],
    [{ commit: _COMMIT, push: "done", pullRequest: { status: "started" } }],
  ])("accepts %j", (progress) => {
    const publication = { ..._FIRST_ACTION, ...progress };
    expect(PUBLICATION_SCHEMA.parse(publication)).toEqual(publication);
  });

  it.each([
    [{ branch: "started", commit: { status: "started" } }],
    [{ commit: { status: "started" }, push: "started" }],
    [{ commit: _COMMIT, push: "started", pullRequest: { status: "started" } }],
    [{ commit: { status: "done" } }],
    [{ note: "unknown" }],
  ])("refuses %j", (progress) => {
    const publication = { ..._FIRST_ACTION, ...progress };
    expect(PUBLICATION_SCHEMA.safeParse(publication).success).toBe(false);
  });
});

describe("PULL_REQUEST_URL_SCHEMA", () => {
  it.each([
    ["https://github.com/acme/demo/pull/7", true],
    ["https://github.com/acme/demo/issues/7", false],
    ["https://github.com.evil.test/acme/demo/pull/7", false],
    ["http://github.com/acme/demo/pull/7", false],
    ["https://github.com/acme/demo/pull/7\n", false],
  ])("says whether %j is a pull request URL: %s", (url, isValid) => {
    expect(PULL_REQUEST_URL_SCHEMA.safeParse(url).success).toBe(isValid);
  });
});
