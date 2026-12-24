import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WATCH_PROBE_FILENAME } from "../cliPlanningSafetyFixtures.ts";
import {
  createMeasuredWatchCallback,
  startVerifiedFixtureWatcher,
} from "./cliPlanningSafetyWatchHelpers.ts";

it("repeated watcher starts leave the directory and event measurements empty", async () => {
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

it("records a deterministically supplied probe filename during measurement", () => {
  const events: Array<{
    target: string;
    eventType: string;
    filename: string | undefined;
  }> = [];
  const callback = createMeasuredWatchCallback({ target: "/fixture", events });
  callback("change", WATCH_PROBE_FILENAME);
  expect(events).toEqual([
    { target: "/fixture", eventType: "change", filename: WATCH_PROBE_FILENAME },
  ]);
});

it("records probe-named writes after measurement starts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-watch-"));
  try {
    const watcher = await startVerifiedFixtureWatcher(directory);
    try {
      await writeFile(join(directory, WATCH_PROBE_FILENAME), "measured");
      await vi.waitFor(() => {
        expect(watcher.getEvents().length).toBeGreaterThan(0);
      });
    } finally {
      watcher.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);
