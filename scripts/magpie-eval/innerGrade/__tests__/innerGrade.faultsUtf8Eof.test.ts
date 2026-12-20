import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { runInOfflineDockerGrader } from "../dockerGrader/dockerGrader.ts";
import {
  appendBoundedStreamChunk,
  finalizeBoundedStream,
} from "../innerGrade.ts";
import { REPO_ROOT } from "./testHelpers.ts";

describe("innerGrade UTF-8 EOF stream finalization", () => {
  it("finalizes incomplete trailing UTF-8 at EOF with replacement char or truncation (F6)", async () => {
    // 1. Unit test: `41 E2` under a 100-byte cap emits `A\uFFFD` with
    // `truncated: false`.
    const generousCap = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(generousCap, Buffer.from([0x41, 0xe2]), 100);
    finalizeBoundedStream({ target: generousCap, maxBytes: 100 });
    expect(generousCap.text).toBe("A\uFFFD");
    expect(generousCap.bytes).toBe(4);
    expect(Buffer.byteLength(generousCap.text, "utf8")).toBe(4);
    expect(generousCap.truncated).toBe(false);

    // 2. Unit test: exact-fit 4-byte cap fits `A` (1 byte) + `\uFFFD`
    // (3 bytes).
    const exactFit = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(exactFit, Buffer.from([0x41, 0xe2]), 4);
    finalizeBoundedStream({ target: exactFit, maxBytes: 4 });
    expect(exactFit.text).toBe("A\uFFFD");
    expect(exactFit.bytes).toBe(4);
    expect(exactFit.truncated).toBe(false);

    // 3. Unit test: tight 3-byte and 2-byte caps discard trailing `E2` and set
    // `truncated: true`.
    const tightThree = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(tightThree, Buffer.from([0x41, 0xe2]), 3);
    finalizeBoundedStream({ target: tightThree, maxBytes: 3 });
    expect(tightThree.text).toBe("A");
    expect(tightThree.bytes).toBe(1);
    expect(tightThree.truncated).toBe(true);

    const tightTwo = { text: "", bytes: 0, truncated: false };
    appendBoundedStreamChunk(tightTwo, Buffer.from([0x41, 0xe2]), 2);
    finalizeBoundedStream({ target: tightTwo, maxBytes: 2 });
    expect(tightTwo.text).toBe("A");
    expect(tightTwo.bytes).toBe(1);
    expect(tightTwo.truncated).toBe(true);

    // 4. Real child-process EOF through `runInOfflineDockerGrader` finalizes
    // `41 E2`.
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-f6-utf8-eof-")),
    );
    const fakeBinDir = join(tempRoot, "bin");
    const fakeDockerPath = join(fakeBinDir, "docker");
    await mkdir(fakeBinDir, { mode: 0o700 });
    await writeFile(
      fakeDockerPath,
      [
        `#!${process.execPath}`,
        'process.stderr.write("__MAGPIE_GRADER_READY__\\n");',
        "process.stdout.write(Buffer.from([0x41, 0xe2]));",
        "process.exit(0);",
      ].join("\n"),
      { mode: 0o755 },
    );
    await chmod(fakeDockerPath, 0o755);

    const prevPath = process.env.PATH;
    try {
      const fixture = await loadFixture("csv-quoted-fields", REPO_ROOT);
      process.env.PATH = `${fakeBinDir}:${prevPath ?? ""}`;
      const dockerResult = await runInOfflineDockerGrader({
        fixture,
        runDir: tempRoot,
        submissionBytes: Buffer.from("export function parseRecord() {}\n"),
        submissionMode: 0o644,
        timeoutMs: 10_000,
        imageDigest: `node@sha256:${"d".repeat(64)}`,
        nodePathInContainer: process.execPath,
      });
      expect(dockerResult.tapOutput).toBe("A\uFFFD");
      expect(dockerResult.outputTruncated).toBe(false);
    } finally {
      process.env.PATH = prevPath;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
