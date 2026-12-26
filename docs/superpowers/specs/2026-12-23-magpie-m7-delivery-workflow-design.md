# Magpie M7 delivery workflow

[Roadmap M7](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m7-delivery-workflow)
• Decisions A1 to E1 • Base `19711c91fa5543f5091ca3211e28ce8c2f8c8ef9`

A person hands Magpie an approved plan. Magpie builds it task by task, runs
the declared checks itself, reviews the result in a fresh read-only session,
fixes only problems it can reproduce, and then offers one pull request. Git
and the network stay untouched until the person confirms that pull request.

## Decisions

Pablo answered each question directly, E1 on 2026-12-24, the rest on
2026-12-23, and G1 and G2 after the two failed live runs. He took the
recommended option every time except G1. Pablo gave no reasons, so the last
column records only the impact on this design.

| ID and scope                | Question and options                                                                                                                                                                                                      | Recommended and why                                                         | User chose                      | Rejected alternatives            | Followed recommendation? | Rationale and impact                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------- | -------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| A1, build surface           | What the person sees: a progress log, the full chat screen per session, or slash commands in one chat?                                                                                                                    | Progress log: one path for terminals and scripts, as in M6.                 | Progress log                    | Full chat screen, slash commands | Yes                      | Unstated. A controller owns guarded RPC children. Stop and resume replace typing.                              |
| A2, build sessions          | One conversation for the whole plan, or a fresh one per task?                                                                                                                                                             | One: the proposal's default, and it avoids slow re-reading.                 | One for the whole plan          | Fresh for each task              | Yes                      | Unstated. Each task still gets its own snapshot and check run.                                                 |
| A3, Git timing              | Touch Git only after confirmation, commit each verified task, or only prepare text and commands?                                                                                                                          | After confirmation: a stopped build leaves no commits behind.               | Only after confirmation         | Commit per task, prepare only    | Yes                      | Unstated. One branch, one commit, one push and one pull request at the end.                                    |
| A4, failed fix              | Undo the failed fix's files, or stop and keep them?                                                                                                                                                                       | Undo: one bad fix should not end the run or leave broken code.              | Undo that fix                   | Stop and keep the files          | Yes                      | Unstated. First automatic restore in Magpie. Failed build tasks keep their files.                              |
| B1, when a check is due     | Must a check pass by the last task that uses it, or after every task that uses it?                                                                                                                                        | By the last task: test-first plans work.                                    | By the last task using it       | After every task using it        | Yes                      | Unstated. Earlier tasks run and record the check without gating on it.                                         |
| B2, pull request gate       | Draft when anything is unverified, only when all is verified, or always with labels? Failing checks block in the first two.                                                                                               | Draft: honest, and check-by-hand plans can still ship.                      | Draft if unverified             | Only if all verified, always     | Yes                      | Unstated. Any failing check blocks the pull request.                                                           |
| B3, hand edits              | On resume, accept edits after showing them, or refuse and replan?                                                                                                                                                         | Accept: a one-line fix should not cost a planning run.                      | Accept after showing them       | Refuse and replan                | Yes                      | Unstated. Scripts pass a flag. The pull request says files were edited by hand.                                |
| B4, reproduction runs       | Run review commands in the real project or a temporary copy?                                                                                                                                                              | Real project: a copy lacks installed dependencies and gives false failures. | In the real project             | In a temporary copy              | Yes                      | Unstated. M4 safety applies, and a command that changes files stops the build.                                 |
| C1, uncommitted changes     | Allow and flag them, or require a commit before the build?                                                                                                                                                                | Allow: replanning after a stop should not need a commit of broken work.     | Allow and flag them             | Require a commit first           | Yes                      | Unstated. Mixed or left-out uncommitted files make the pull request a draft.                                   |
| C2, open reproduced problem | After two rounds, offer a draft that lists it, or block the pull request?                                                                                                                                                 | Draft: the model wrote the command and may be wrong.                        | Draft that lists it             | Block the pull request           | Yes                      | Unstated. Open problems go at the top of the description.                                                      |
| C3, commit method           | Commit normally on the new branch, or build the commit in the background?                                                                                                                                                 | Normally: the person's hooks and signing run.                               | Normal commit, new branch       | In the background                | Yes                      | Unstated. The person ends on the new branch. Changed files stop the push.                                      |
| C4, overall design          | Write the spec, or change something first?                                                                                                                                                                                | Write the spec: it gets its own review before the plan.                     | Write the spec                  | Change something first           | Yes                      | Unstated. Approves the flow below.                                                                             |
| D1, written spec            | Approve this spec and start the plan, or request changes?                                                                                                                                                                 | Approve: it matches the 12 answers above.                                   | Approve, write the plan         | Request changes                  | Yes                      | Unstated. Starts the implementation plan only. Code still needs a separate approval.                           |
| E1, implementation plan     | Approve this plan and start the implementation, or request changes?                                                                                                                                                       | Approve: it covers the approved spec with 16 test-first tasks.              | Approve                         | Request changes                  | Yes                      | Hand off to Claude Sonnet 5.6 medium as controller for the subagent-driven implementation.                     |
| F1, execution after Task 5  | The relay closes a task only when reviews report nothing, and Task 5 kept drawing Minor findings. Plain subagents, a new relay run for Tasks 6-16, or a strict relay run including Task 5?                                | Plain subagents: same reviews, and no repeat of the loop.                   | Plain subagents                 | New relay run, strict relay      | Yes                      | Unstated. Critical and Important findings are fixed, Minor ones listed. Relay proof records stop after Task 4. |
| F2, older launch gaps       | Ordinary and planning launches run a command after a backslash-continued line unasked, and miss `git diff --output` as a write. Record as follow-up, or fix in M7?                                                        | Record as follow-up: the plan says those launches must not change.          | Record as follow-up             | Fix in M7                        | Yes                      | Unstated. M7 leaves both launches unchanged.                                                                   |
| G1, failed live run         | The live run failed at planning on an option label over a limit the prompt never states. Rerun unchanged, fix the planning prompt then rerun, or leave it failed?                                                         | Rerun once unchanged: it changes no code.                                   | Fix the prompt, then rerun      | Rerun unchanged, leave failed    | No                       | Unstated. M7 now changes M6's planning prompt.                                                                 |
| G2, second failed live run  | The second live run failed at drafting: a sentence of the planning prompt can be read as asking for exclusions on every task, which the schema rejects. Fix the sentence and rerun, resume unchanged, or leave it failed? | Fix the sentence and rerun once: the prompt caused the misreading.          | Fix the sentence and rerun once | Resume unchanged, leave failed   | Yes                      | Unstated. If it fails again the live check is recorded as not met.                                             |

Before C4 Pablo was also told these choices: the model may not change Git or
publish anything during a build, code writes the pull request text, a check
that failed before the build also blocks the pull request, one review reports
at most four problems, and there is no separate `quick` mode because
`magpie --magpie-checks` already gives one build session with checks.

## Entry, states and output

Reserve a leading `--magpie-build` in `birds/magpie/src/main.ts`, next to
`--magpie-plan`. Load the controller only inside that branch. Follow the M6
grammar rules: strict `node:util` parsing, one help builder, no model request
for help or version, no fallback to ordinary coding, nothing forwarded to pi.

```sh
magpie --magpie-build "$plan_id"
magpie --magpie-build --resume "$build_id"
magpie --magpie-build --resume "$build_id" --accept-changes
magpie --magpie-build --resume "$build_id" --status
magpie --magpie-build --resume "$build_id" --open-pr "$handoff_sha256"
magpie --magpie-build --resume "$build_id" --close
```

`--base <branch>` and `--remote <name>` are accepted on a new build and on a
plain `--resume`. They are refused with `--open-pr`, because its digest
already fixes both. `--non-interactive` forces pipe behavior on a terminal.

| State       | Meaning                                                              | Allowed next                                        |
| ----------- | -------------------------------------------------------------------- | --------------------------------------------------- |
| `running`   | A live process owns the build. After a crash it counts as `stopped`. | Wait, or resume once that process is gone           |
| `stopped`   | A task, safety rule or interruption ended the run early.             | Resume, status, close                               |
| `ready`     | Tasks, review and the last full check run are finished.              | Open the pull request, change base or remote, close |
| `published` | The pull request exists and its URL is saved.                        | Status only                                         |
| `closed`    | The person ended the build without a pull request.                   | Status only                                         |

Progress, prompts and reports go to stderr through core `Output`. Print one
line per task, tool call, check result, finding and undo, with untrusted text
passed through `escapeForDisplay`. Never print reasoning. On success print
exactly one version-1 JSON object on stdout with the build ID, plan ID, state,
report and next command, and exit 0. A stop, refusal or interruption exits
nonzero with empty stdout and names the `--status` command, which returns the
same report as JSON. Status and close need no model server.

## Approved plan to running build

1. Resolve the workspace with M6's `createPlanningScope`, read the plan with
   `readPlan`, require an intact approval receipt and call `revalidatePlan`.
   A drifted tree, changed draft or lost baseline refuses with M6's remedy.
2. Take one build lock per workspace identity under the same Magpie home.
   It records the build ID and process ID. Take over a leftover lock only
   when that process no longer exists. Never signal another process.
3. Pin the plan's draft and decision identities and hashes in the build.
   Every resume rereads them. It does not repeat M6's tree comparison,
   because the build itself changes the tree.
4. In a Git repository record the checked-out branch, `HEAD`, a hash of the
   index entries and the paths with uncommitted changes. Warn about those
   changes (C1). A plain folder can build, but gets no pull request offer.
5. Run every declared check once before the first model request. These
   starting results show which checks already failed. A plan without checks
   can build, but the result is unverified and Magpie says so at the start.

## Steps in guarded children

The parent controller owns the terminal, records and decisions. It never
generates text or runs project commands itself, apart from the confirmed Git
and `gh` commands. It runs one child at a time and reaps it before the next.

| Child  | Launch                                                                              | Work                                                             |
| ------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Build  | `--mode rpc --no-session --magpie-build-rpc <buildId>.<nonce>`                      | One conversation for all tasks, and one fresh child for each fix |
| Review | M6's read-only `--magpie-plan-rpc` child and `openConversation`, behavior unchanged | One fresh conversation per review round                          |

Extract M6's child process, JSONL framing, timeout and reaping code into a
shared module that both conversations use. Keep M6's behavior and tests.
Keep the locked model, system prompt, tool names, schemas and result formats
identical to ordinary Magpie. Only the user messages differ.

**Two kinds of step.** A _model step_ is one prompt for one task or one fix.
A _measurement_ runs named checks once with no model request. The build child
registers one internal command for measurements, which pi reports as `handled`
without starting an agent run. Both kinds use the existing M4 run, snapshot,
consent, timeout and output rules and write an ordinary M5 ledger. Measurements
launch through the same preflight, so they need the model server too.

Before each step the parent writes a private `step.json` with the build ID,
nonce, step number, kind and ordered checks. The child reads it, requires the
expected nonce and next number, and pins those checks for that step alone. A
missing, stale or repeated step fails before any model request or command.

**Trust only records.** After a step the child sends one status with matching
IDs through the RPC extension channel. The parent then reads the ledger, checks
its fields independently with the M5 readers, and rescans the working files
with the ledger's own run ID. Stderr notices, streamed text and model claims
never decide an outcome, and a missing status is a failure. Stderr can also
arrive after the matching event on stdout (journal issue I14).

**Consent.** When M4 asks to confirm a risky command, the parent shows it with
"Refuse" selected first and returns the person's answer. M4's 60-second limit
stays, and no answer refuses the command. Without a terminal, always refuse.

**Git and publishing.** In build children, refuse every `git` subcommand
outside a read-only list (such as `status`, `diff`, `log`, `show` and
`blame`), every `gh` command, and recognized package or image publishing.
Refuse before consent, so a person cannot approve one by accident. Scripts can
still move Git indirectly. Compare the branch, `HEAD` and index hash after
every step and stop the build on any change. Remote-tracking refs may move,
because editors fetch in the background.

## Building the tasks

Send the first message as a fixed prefix plus data: goal, chosen approach,
assumptions, criteria, exclusions, cited findings, the full task list and the
first task. Each later message carries one task with its files and criteria.
Cap the first message at 96 KiB and drop cited findings first, with a visible
count. State that the criteria win when a task's wording is unclear (journal
issue I13), and that Magpie runs the checks and handles Git.

After each task the evidence gate decides which checks must pass (B1):

| Check                                    | After task `Tk`                                                              |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| Last linked by `Tk` or an earlier task   | Must pass. M5 gives up to two repair attempts.                               |
| Linked by `Tk`, and also by a later task | Measured and recorded. It does not gate this task.                           |
| Linked only by later tasks               | Not run yet.                                                                 |
| Linked by no task, passing at the start  | Must keep passing.                                                           |
| Linked by no task, failing at the start  | Runs in the full check runs only. It blocks the pull request while it fails. |

Pass the must-pass checks to M5 as that step's whole selection, in declared
order, so M5's verdict rules stay unchanged. With nothing due, a clean finish
completes the task as unverified. After the last task every linked check is
due. M4's 60 minutes, 100 turns and 20 unchanged tool turns apply to each step.

Record the files each task changed. Files outside the task's targets are
allowed and listed, and a task that changed nothing is reported. A failed
check after two repairs, a guard stop, an unstable tree or a lost child stops
the build. Keep all files as they are and show the task, the failing checks,
changed files, snapshot location and resume command.

**Resume.** Continue from the first unfinished step in a fresh child. Its
first message carries the plan plus what the records say is finished. If the
working files differ from the state saved at the stop, list the added, changed
and deleted paths and ask the person to accept them. Scripts pass
`--accept-changes`. Without acceptance nothing runs. On acceptance record the
paths as edited by hand, rerun every check and retry the unfinished step. Tell
the model to keep those edits. A stop saves the state after the child exits,
so the build's own partial work never counts as a hand edit. A crash cannot
save it, so that partial work is listed for acceptance too, as changes from an
unknown source. A `ready` build with changed files works the same way: accept
them, rerun the last full check run and get a new hand-off digest.

## Review, reproduction and fixes

Run every check once after the last task, then start the first review round.
Give the reviewer the criteria without passing evidence first, then the other
criteria, check results, changed paths and a diff. In the second round add the
earlier findings and their outcomes. Build the diff from the snapshot taken at
the start and the current files. Cap it at 64 KiB in whole files and list what
was left out. The reviewer can read any eligible file but cannot run commands.

Require one strict JSON object with zero to four findings:

| Field                     | Rule                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `title`, `criterionId`    | One nonblank line. The criterion is optional and must exist.                                            |
| `path`, `line`, `excerpt` | A line the reviewer actually read that still matches the current file, checked with M6's citation code. |
| `expected`, `observed`    | Nonblank text, at most 2 KiB each.                                                                      |
| `command`                 | One line under M5's command rules, distinct within the round. It must fail now and pass once fixed.     |

The controller assigns IDs such as `R1F2`. A command identical to a declared
check reuses that check. A finding with a bad citation or
command is listed as unverified, and the others continue. If the whole
response is invalid, record an incomplete review, make the pull request a
draft and go on to the last check run. Never read "no findings" as proof.

**Reproduce.** Measure each finding's command in its own run. It counts only
with an ordinary exit from 1 to 125 on a stable tree. Success, a missing
command, a signal, a timeout, a refusal or lost output leaves it unverified.
A command that changes project files stops the build (B4). Show unverified
findings to the person with the reason, and never fix them.

**Fix.** Take reproduced findings in order, one fresh build child each. Send
the finding, its real output and the related criterion. The step's checks are
the finding's command, every check that now passes, and the commands of fixes
already kept. The command must fail again before the model starts. If it
passes, mark the finding unverified and skip it. The fix is kept only when all
of those checks pass within M5's two repairs. Raise the ledger's row limit from
8 to 16 for this. The caller's limit of 8 declared checks stays.

**Undo.** Restore the files a rejected fix changed (A4) only after its child
has exited:

1. Require the working files to match the scan taken when the fix ended, and
   verify the fix's snapshot manifest and file hashes.
2. Copy the fix's version of each affected file to private build storage.
3. Put back changed and deleted files with their bytes and mode, and remove
   files the fix added. Each write is a same-folder temporary file and rename.
4. Rescan and require the exact state from before the fix.

If a check in this list fails, change nothing more, stop the build and print
the manual restore steps. Undo covers only files that M4 snapshots, so ignored
files, dependencies and protected paths are outside it. An edit someone else
makes while a fix runs looks like part of the fix. The private copy keeps it.
An interrupted fix is not undone. Resume handles it as saved partial work.

**Stop rules.** Run at most two rounds. Start the second only when the first
kept a fix. End the loop early when nothing reproduces, a guard budget runs
out, or a finding repeats one already tried (same command, or same path,
excerpt and criterion). Reproduced findings that remain are open problems.

## Hand-off and pull request

Run every check once more after the last fix. If a check that must pass now
fails, the build is `stopped`. Otherwise it is `ready`. A criterion is
verified only when all its links are declared checks that passed in this last
run on the current files. A check-by-hand link leaves it unverified.

| Situation                                                                                                                          | Offer                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Any declared check fails, including one that failed before the build                                                               | None. Show the failing check.             |
| No Git repository, detached `HEAD`, no GitHub remote, no `gh`, no known base or no changed files                                   | None. Show the reason and fix.            |
| Unverified criterion, open or unverified finding, incomplete review, mixed or left-out uncommitted files, or a plan without checks | Draft pull request that lists each reason |
| Everything above is clear                                                                                                          | Pull request                              |

Write `handoff.json` with the title, description, draft reasons, remote, base,
new branch name, exact paths with hashes, left-out uncommitted paths, commits
already ahead of the base, `HEAD` and the tree digest. Hash its exact bytes and
show the same data on the terminal and in JSON. Build it with no network
request. The base defaults to the remote's recorded default branch. Ask for
`--base` when Git does not know it.

Code writes the title from the plan's goal and the description from records:
open problems, draft reasons, a table of criteria against check results,
assumptions, unverified findings, files edited by hand and files changed
outside the plan. Quote model text, such as finding titles, as data and escape
Markdown and `@` mentions in it. Include the command for each open problem.
Leave out absolute local paths, run IDs, raw output and declared check commands.

On a terminal offer "Leave as is" first, then "Open pull request" (or "Open
draft pull request") and "Close without a pull request". Escape and Ctrl-C
leave the build ready. Scripts pass the exact digest to `--open-pr`. Nothing
else counts as confirmation, including `--accept-changes` and M6's approval.

After confirmation, recheck the digest, working files, branch, `HEAD` and
index. Then run these from the parent with argument arrays, no shell, and the
person's own Git and `gh` configuration:

1. Create `magpie/<goal-slug>-<short-id>` and switch to it. Refuse an existing
   name.
2. Stage and commit only the listed paths, with the person's hooks and
   signing. Leave other staged changes staged.
3. Rescan. Stop before pushing if a hook changed the working files or the
   commit does not contain exactly the listed paths (C3).
4. Push the new branch without force.
5. Open the pull request with `gh pr create`, passing the description through
   a private file, and save the URL.

Save each finished action. After a failure, report exactly what exists and
let the same command continue from there. Before creating a pull request,
look for one already open from that branch, in case an earlier response was
lost. Never merge, amend, force-push, delete a branch or switch back.

## Private records

Store builds under `<MAGPIE_HOME>/builds/<id>/` with M6's rules: random 32-hex
IDs, owned `0700` directories, `0600` single-link files, strict versioned
schemas, atomic synced writes and a refusal after an uncertain write. Extract
the file primitives from `planning/store` for both to use.

| Record             | Content                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `build.json`       | Plan pins, Git pins, task and round progress, check results, findings, hand edits, guard run IDs |
| `step.json`        | The one step the current child may run                                                           |
| `handoff.json`     | The exact pull request data the person confirms                                                  |
| `publication.json` | Finished Git and pull request actions                                                            |
| `undone/`          | File versions removed by an undo                                                                 |

Each step also keeps an M4 snapshot of up to 100 MiB under `guards/`. Magpie
does not delete records, so `--status` lists the directories a build used.
They can contain source code and command output.

## Units

Keep everything in `birds/magpie`. Leave shared core, `magpie-legacy`, the M2
goldens and lockfiles alone, and add no dependencies.

| Unit under `src/delivery/` | Responsibility                                                  | Depends on                    |
| -------------------------- | --------------------------------------------------------------- | ----------------------------- |
| `args`, `runDelivery`      | Grammar, terminal prompts, stage order, output                  | All units below               |
| `store`                    | Private records, lock, resume validation                        | Shared private-file code      |
| `schedule`                 | Pure rules: which checks are due, stop rules, criterion status  | Plan and result types only    |
| `conversation`             | Build child, consent answers, progress events, step results     | Shared RPC child code         |
| `review`                   | Diff, prompts, finding schema, citations, reproduction verdicts | M6 conversation and citations |
| `undo`                     | Checked restore from an M4 snapshot                             | M4 manifest readers           |
| `handoff`, `publish`       | Pull request data and text, then Git and `gh` actions           | `store`, `schedule`           |

In the guards, add a build mode beside planning mode: per-step check
selection, the measurement command, the Git and publishing refusals and the
status signal. Ordinary and planning launches keep their current behavior.

## Verification required for M7

Use red/green tests with disposable projects and homes, the existing controlled
loopback model fixture and the PTY driver. Test publishing only against a local
bare repository and a stub `gh` on a private `PATH`. No test or canary may push
to GitHub or open a real pull request without separate approval from Pablo.

| Roadmap criterion                   | Required evidence                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks follow the plan and the gate  | Refuse a missing, declined, altered or drifted approval with zero model requests. Prove task order, a test-first plan, a check failing before the build, a regression, repair exhaustion, no declared checks, files outside the plan, and stale or repeated steps. Show that a false "done" claim, a missing status or an altered ledger cannot finish a task.                |
| Findings need reproducible evidence | Cover a real failure, success, exit 127, timeout, refusal, a command that changes files, a bad citation, an invalid response and a failure that does not repeat. Count zero fix requests for every unverified finding.                                                                                                                                                        |
| Fixes stop or roll back             | Keep a good fix. Undo one that fails its command and one that breaks another check, comparing bytes, modes, added and deleted files. Refuse an undo after an outside edit, a damaged snapshot or a link swap. Interrupt an undo between files and show nothing is lost.                                                                                                       |
| Rounds stop with a hand-back        | Reach the two-round limit, a repeated finding, no reproduction and a budget stop. Check the report and exit code of each. Interrupt every stage, resume it, and accept and refuse hand edits on a real terminal and through flags.                                                                                                                                            |
| Pull request needs confirmation     | Prove zero Git changes and zero `gh` calls before confirmation, on cancel, with a wrong digest and after drift. Cover pull request, draft and no offer for each row above, a hook that edits files, other staged changes, an existing branch, a rejected push, a lost `gh` response and continuing after each. Check that the description separates verified from unverified. |
| Safety and existing behavior        | Refuse model attempts to commit, push, use `gh` or publish, including through wrappers. Detect a script that commits. Test consent, no answer and no terminal. Keep planning, ordinary launches, first-request parity and M2 goldens unchanged, and leave no child process behind.                                                                                            |

Run focused tests, `pnpm check`, `pnpm test:scripts` and the offline Harbor
suite serially with `SKIP_SKILLS_INSTALL=1`. Two isolation tests in
`pnpm test:scripts` already fail on this laptop (journal issue I12), so report
them separately. Record added message bytes, estimated tokens, turns and time
for each stage.

Finish with one supervised run on the prescribed local model in a disposable
Git project: plan, approve, build two tasks, review and stop at `ready`, then
publish to the local bare repository with the stub `gh`. Inspect the files,
ledgers and description independently. Record model-quality gaps as they are,
such as weak findings or a low reproduction rate. Follow M3's admission limits
and never download, unload or evict a model. Update the runtime and
architecture documents with flags, states, limits, retention and results.

## Limits and exclusions

- Magpie cannot prove that a check or a review command is meaningful. The
  person still reads the pull request.
- Scans see working files at points in time. They cannot freeze other writers
  or cover ignored files, dependencies and protected paths.
- The Git and publishing refusals catch recognizable commands. They are not a
  sandbox for arbitrary scripts.
- M7 excludes merging, releases, other Git hosts, several pull requests per
  plan, changing the plan during a build, typing to the model during a task,
  skipping review, running reproductions against older code, a second review
  model, scouts, parallel generation and evaluation campaigns.
