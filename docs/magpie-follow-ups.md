# Magpie Follow-ups

This is the checklist for
[M11: Close out follow-ups](roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m11-close-out-follow-ups).
It holds the loose ends that M1 to M7 left behind, collected on 2026-12-29. Add new
follow-up work here as later milestones finish.

- Each item ends with the milestone it came from.
- An item marked **(recorded)** comes from a review or journal note and was not checked
  again when this list was written. The others were checked against the code or docs.
- Close an item by fixing it, or by deleting it with the reason in the commit message.

## Command refusals and safety

- [ ] In ordinary and planning launches, a command after a backslash-continued line runs
      without a question, and `git diff`, `log`, or `show` with `--output` is not treated
      as a write. (M4)
- [ ] `VAR=1 cd dir && ...` loses the `cd`, so later targets are judged against the
      workspace. This applies to every launch mode. (M4)
- [ ] The build command policy does not refuse some publishers and runners: `bundle exec`,
      `mise`, `parallel`, `fish`, `changeset`, `lerna`, `npm unpublish`, `npm dist-tag`,
      `yank`, and `podman artifact` or `farm`. (M7)
- [ ] Some harmless forms, such as `for hub in` and array syntax, are refused. (M7)
      **(recorded)**
- [ ] The check for a `.git` folder around the Magpie home covers only the missing parts of
      the path, and a sticky world-writable home is accepted. (M6)
- [ ] A plan may name targets that contradict each other, such as `x` and `x/child`. (M6)
- [ ] Symlinks, hard links, and nested repositories are missing from the workspace digest.
      (M5, M7) **(recorded)**

## Publishing and hand-off

- [ ] The push names the branch, not the commit that was checked. (M7)
- [ ] A fork's pull request can be taken for the published one, because
      `isCrossRepository` is not read. (M7)
- [ ] An existing remote branch that the new commit follows from is moved forward. (M7)
- [ ] The goal is used as typed for the pull request title and commit message, so
      `Fixes #12` or an `@name` takes effect on GitHub. (M7)
- [ ] The branch name is built from the goal before redaction. (M7)
- [ ] The suggested `git switch` command does not quote the branch name. (M7)
- [ ] `ssh` or `gpg` can still ask for input despite `--non-interactive`. (M7)
- [ ] A Git LFS clean filter may write objects before the person confirms. (M7)
      **(recorded)**
- [ ] The terminal confirmation leaves out the HEAD commit and file hashes that the digest
      covers. (M7)
- [ ] A commit subject that is not UTF-8 blocks a finished build. (M7) **(recorded)**
- [ ] Choosing "Open" does nothing when `handoff.json` cannot be read. (M7)
- [ ] A hook that reformats and re-adds files leads to `git restore` advice that cannot
      help. (M7)
- [ ] A second error while building the stop message can hide the first. (M7)
- [ ] The advice to unstage files can block a resume. (M7) **(recorded)**
- [ ] A confirmed deletion that is missing from the index fails every retry. (M7)
      **(recorded)**
- [ ] A build that only reverts changes does not say which uncommitted edits were lost.
      (M7) **(recorded)**
- [ ] Ignored build output can be missing from a build shown as verified, and the docs
      overstate what is reported. (M7) **(recorded)**

## Undo, resume, stop, and saved records

- [ ] Undo can remove files that only a deleted, self-ignoring `.gitignore` had hidden. A
      copy is kept, and the manual step does not say the restored file must ignore itself.
      (M7)
- [ ] An ignored file that is deleted and created again shows as deleted. (M7)
      **(recorded)**
- [ ] Undo fails when a file replaced a folder that holds `.gitignore`, and removes an
      empty folder that existed before. (M7) **(recorded)**
- [ ] Undo edge cases: an overwrite window between check and rename, `mkdir` through a
      swapped parent, failure on hidden output, and retry after a case-only rename on
      macOS. (M7) **(recorded)**
- [ ] Undo compares only how many entries were omitted, so swapped untracked links pass.
      (M7) **(recorded)**
- [ ] The Git index advice leads nowhere for a file that was already staged. A code comment
      says the suggested commands lose no uncommitted work, which review disputed. (M7)
- [ ] A resume through a symlinked path throws without saying how to fix it, and a left
      over `.lock` file blocks later reads with a manual remedy that can fail. (M7)
      **(recorded)**
- [ ] Narrow timing gaps: a scan race before a fix, a verified task repeating after a kill
      between two saves, and late writes or Ctrl-C between steps reading as hand edits.
      (M7) **(recorded)**
- [ ] Files saved between plan revalidation and the first scan are built from without a
      note. (M7)
- [ ] `--status` and `--close` need an intact plan. (M7)
- [ ] The first and last saves of a step sit outside its error handling, and a failed save
      can replace the real stop reason. (M7)
- [ ] Step checks have gaps: a removed `.git` reads as no drift, a reused ledger run ID is
      accepted, the snapshot comparison is one-way, the Git comparison is skipped after an
      earlier problem, and an unscannable tree throws. (M7)
- [ ] A resumed build sends earlier work to the model without saying whether a person made
      the change, and sends accepted partial work as never to be undone. (M7)
- [ ] A failed scan gives an incomplete list of changed files. (M7) **(recorded)**
- [ ] A new device number after a restart makes saved plans unreadable, and the retention
      docs do not say so. (M6)

## Review and fix loop

- [ ] One wrongly typed field, such as a line number sent as text, discards the whole
      review. (M7)
- [ ] A valid finding is dropped when its command repeats one that never ran. (M7)
- [ ] The encoded review message has no overall size limit. (M7)
- [ ] Any exit code from 1 to 125 counts as reproduced, so a command that always fails
      qualifies. (M7)
- [ ] A fix is checked only against its finding's command. In the live run a wrong fix was
      kept, its criterion showed as verified, and the pull request was not a draft. (M7)
- [ ] Messages that mislead: "may have repaired it" after a timeout, the loop-end reason
      after an interrupted fix that had repaired the problem, and "It left no changes" for
      a rejected fix that deleted a link. (M7)
- [ ] A finding can end unverified instead of open, and a kept fix may break a check that
      only the final run catches. (M7) **(recorded)**
- [ ] Writes that land after a finding is saved are not handled. (M7) **(recorded)**
- [ ] The pull request description does not mention findings that were fixed, so a reader
      cannot tell that review changed the code. (M7)

## Planning

- [ ] The prompts do not state several reply limits: 2048 bytes of prose, a one-line
      excerpt, a 64 KiB reply, and at most 32 criteria, tasks, or exclusions. (M6)
- [ ] One bad model reply loses the whole stage: there is no retry, the reply is not kept,
      and the message may not say what was wrong. (M6)
- [ ] The depth menu is garbled below 66 columns, and any core menu below 50. (M6)
- [ ] Resuming with answers scans the workspace twice. (M6)
- [ ] A child that exits cleanly but takes over 5 seconds fails a planning run. (M6)

## Messages and build report

- [ ] A missing plan ID is an error, even on a terminal where it should be asked for. (M7)
- [ ] Without a Magpie home, an unknown plan ID prints a storage error instead of "No saved
      plan". (M6)
- [ ] `--resume <unknown-id> --status` advises running the same command again. (M7)
- [ ] A refused model step says only "ended without a status". (M7)
- [ ] The report shows only the first and last check rows. (M7)
- [ ] Ctrl-C at a consent question prints "Nobody answered in time", and closing the
      terminal there may crash. (M7) **(recorded)**
- [ ] There is no progress event for checks, and the progress callback is unguarded. (M7)
- [ ] Build timeouts are validated only after the child process starts. (M7)
- [ ] Sixteen long quoted commands can exceed the 64 KiB step file, which stops the step.
      (M7) **(recorded)**
- [ ] Elapsed time can print as `1m60.0s`. (M4)
- [ ] A swapped foreign model is reported as "observed 1, expected 1". (M3)

## Evaluation

- [ ] Current `magpie` cannot be scored: the only evaluation configs are `bare-pi` and
      `magpie-legacy`. M8 and M9 need evaluation, so they may need this first. (M2)
- [ ] Nothing has measured what M4 and M5 changed, and the runtime doc still says M5 owns
      the benchmark campaigns. (M4, M5)
- [ ] The process evaluation in the proposal (workflow tasks, guard firing rates,
      compactions) was never built. (M2)
- [ ] The task set cannot show improvement: both arms already pass every task. (M2)
- [ ] Evaluation is set up on only one development machine, and a fresh preparation may not
      match the pinned archive since the lockfile changed. (M2, M3) **(recorded)**
- [ ] Evaluation config files do not hold the initial prompt and token overhead that M2
      asked for. It is recorded only in campaign evidence and docs. (M2)
- [ ] The write-versus-edit and read-before-edit observations have no rule for when they
      become guards, and the collected traces were never reviewed. (M4)

## Live verification

- [ ] Only one small build has run on the prescribed model. Undo, resume, stop, consent,
      draft pull requests, and an interactive build have never run live. (M7)
- [ ] One finding took 26 of 46 model requests and 20 of 31 build minutes. (M7)
- [ ] Planning has run live only at full depth and non-interactively. Standard depth, a
      terminal session, dismissal, `--answers`, declared checks, and `--baseline-run` have
      not. (M6)
- [ ] Nonzero `cacheWrite`, the truncation block, longer leases, and compaction have only
      controlled tests. (M3)
- [ ] Some M7 manual review steps that need a model or GitHub were checked by reading
      only. (M7)

## Tests and environment

- [ ] Two script tests fail on the development machine: the isolation matrix in
      `barePi.runtime.test.ts` and `launchProbe.test.ts`. They are the last step of
      `pnpm check`, so they are also skipped whenever an earlier step fails. (M2)
- [ ] Apple's Python writes bytecode caches into protected temporary homes and breaks the
      isolation tests; the workaround is another Python first on `PATH`. (M3)
- [ ] Tests that fail under load: the stalled-body abort test in `chatTransport`, the
      transport-loss case in `cliIntegrityWire`, checkpoint capture, RPC abort, output
      overflow, and `cliPlanning.pty`. (M3 to M7)
- [ ] Indirect `uv` dependencies of the pinned Harbor are not locked, so runs need
      `UV_EXCLUDE_NEWER`. (M2)
- [ ] `skills-lock.json` still lists `diff-review`, which was removed upstream. (M5)
- [ ] Six orphaned test processes on the evaluation machine were never cleaned up. (M2)
      **(recorded)**
- [ ] A competing run in the campaign ownership test still lacks fake runners, so a
      regression would start real ones. (M2)
- [ ] No Ctrl-C test covers the run after the last task or its rerun, although the M7
      design asks to interrupt every stage. (M7)
- [ ] A script that commits is tested only for a single step, and an altered approval only
      at resume. (M7)
- [ ] Some tests use the real `PATH`, the drift test checks "no Git change" weakly, and the
      build measurement abort test is unrealistic. (M7)
- [ ] Planning tests never check the menu title on each redraw, non-ASCII widths, a real
      child with a disallowed prefix, or command-line output against JSON. (M6)
      **(recorded)**
- [ ] No test covers the `invalid-rows` result of the Ollama adapter. (M3)
- [ ] Many `toThrow()` assertions do not check which error was thrown. (M6, M7)

## Code cleanup

- [ ] An abort just after header inspection throws without cancelling the response body.
      (M3)
- [ ] The cache clone builds settled results by hand instead of using
      `Promise.allSettled`. (M2)
- [ ] The sanitized Git environment exists twice. (M4)
- [ ] Failed verification can leave empty spill files, blobs, or run folders. (M4)
- [ ] A thrown check can keep output after the run loses ownership, and a short window
      after freezing does not block `tool_call`. (M5)
- [ ] `runtime/ollama/metadata.ts` and `runtime/__tests__/observations.ts` lack the helper
      suffix, and `fakeOllama.ts` is very long. (M3)
- [ ] Build refusal logic is spread over the parser files, some comment lines in `guards`
      exceed 80 columns, `rpcChild` imports planning helpers, and `publishBuild.ts` has
      `savedPublication: savedPublication`. (M7)
- [ ] Smaller review notes: mutable `gitEnv` types, a serializer that omits `createdAt`,
      unnormalized path resolver errors, a truncation edge in `_sliceBoundedSuffix`, and
      test style. (M3 to M6) **(recorded)**

## Documentation

- [ ] `magpie-evaluations.md` cites `shared/processGroup.ts` and places
      `createPinnedOllamaClient` in `l2Controls.ts`. Both have moved. (M2)
- [ ] `magpie-runtime.md` describes the M5 command-line evidence tests as one file, and the
      M6 section names test files that have been split or removed. (M5, M6)
- [ ] "Known gaps" for M7 lists only a few of the items on this page. (M7)

## Open design questions

- [ ] Should checkpoints and spill files be pruned? They are kept forever. (M4)
- [ ] Should startup check the pi version or shape that the abort wrapper relies on? (M5)
- [ ] Should a model edit to a script that a declared check runs be flagged? (M5)
- [ ] Do globally ignored files belong in checkpoints and the evidence digest? Git runs
      without the person's global config there, so they are probably included. (M4, M5)
      **(recorded)**
- [ ] Should the truncation threshold be revisited, and should a pi upgrade checklist
      re-audit the session gate? (M3)
- [ ] For the baseline: is Colima `sudo` acceptable, should any `packages/core` edit break
      the baseline check, and should old quarantine notes stay? (M2)

## Accepted limits to confirm

These were accepted on purpose. M11 decides whether to keep them.

- [ ] The command refusals are no sandbox: contrived shell forms get past them. (M7)
- [ ] Deleting a Git-ignored file goes unnoticed. (M7)
- [ ] A measurement row edited after the end of a run cannot be detected. (M7)
- [ ] A killed process loses its running step, and a folder outside Git gets no Git
      comparison. (M7)
