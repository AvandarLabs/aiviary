import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WATCH_PROBE_FILENAME } from "./cliPlanningSafetyTestTypes.ts";
import { startVerifiedFixtureWatcher } from "./cliPlanningSafetyWatchHelpers.ts";

it("reliably verifies repeated watcher starts without measuring probes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-watch-"));
  try {
    await Array.from({ length: 20 }).reduce(async (previous) => {
      await previous;
      const watcher = await startVerifiedFixtureWatcher(directory);
      try {
        expect(await readdir(directory)).toEqual([]);
        expect(watcher.getEvents()).toEqual([]);
      } finally {
        watcher.close();
      }
    }, Promise.resolve());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 140_000);

it("records probe-named writes after measurement starts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-watch-"));
  try {
    const watcher = await startVerifiedFixtureWatcher(directory);
    try {
      await writeFile(join(directory, WATCH_PROBE_FILENAME), "measured");
      await vi.waitFor(() => {
        expect(
          watcher.getEvents().some((event) => {
            return event.filename === WATCH_PROBE_FILENAME;
          }),
        ).toBe(true);
      });
    } finally {
      watcher.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
