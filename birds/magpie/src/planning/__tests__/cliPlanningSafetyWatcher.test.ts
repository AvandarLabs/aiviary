import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
}, 45_000);
