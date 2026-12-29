# Magpie builds an approved plan, checks each task, and opens one confirmed pull request

<small>Prepared December 26, 2026</small>

<small>

> <table border="0">
> <tr><th colspan="2">Files</th><th colspan="2">Lines</th></tr>
> <tr><td>Changed (total)</td><td>368</td><td>Insertions (+)</td><td>48,285</td></tr>
> <tr><td>Added</td><td>269</td><td>Deletions (-)</td><td>3,859</td></tr>
> <tr><td>Deleted</td><td>2</td><td>Net change</td><td>+44,426</td></tr>
> </table>

</small>

## 1. Purpose

Magpie, the coding agent in this repository that runs on a local model, could
already plan a goal and have a person approve the plan, but nothing carried the
plan out. A person who did that by hand in an ordinary session had no proof that
each task's checks<sup>G6</sup> passed, no record to continue from after an interruption, and
a model that was free to run `git commit` or `git push`. For a plan such as
"make `parseDate` reject impossible dates", the person now runs one command and
ends with either a pull request they confirmed or a saved reason why there is
none.

This change:

- Decides which of the person's checks<sup>G6</sup> must pass after each task, so a plan can write a failing test first (§4).
- Runs each task through a second Magpie process and accepts its result only after verifying it independently (§5).
- Saves every step<sup>G23</sup>, so a stopped build resumes where it left off and shows any hand edits first (§6).
- Has another, read-only Magpie process review the changes, and keeps a fix only when the reviewer's failing command then passes (§7).
- Changes Git only after the person confirms one exact pull request (§8).
- Moves code that planning and building both need into shared places, and states two planning rules to the model more precisely (§9).

## 2. Background technical context

```text
birds/magpie/
├── extensions/
│   └── magpieModelLock.ts     (changed)
└── src/
    ├── planning/              (changed)
    ├── delivery/              (new)
    └── guards/
        ├── bindGuards/        (changed)
        ├── safety/            (changed)
        ├── checkpoint/        (changed)
        └── evidence/          (changed)
```

<small>

| Unit                 | What it is                                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `magpieModelLock.ts` | The extension (code loaded into the agent) that every Magpie session with the model starts with: it locks the local model and attaches the guards<sup>G11</sup>. It now also sets up the guards for a build child<sup> G3</sup>.                               |
| `planning/`          | The `magpie --magpie-plan` workflow, where a person approves a saved plan of tasks, acceptance criteria<sup> G1</sup> and checks<sup>G6</sup>. A build carries out that plan, and starts its review child<sup> G19</sup> with planning's read-only child code. |
| `delivery/`          | The new `magpie --magpie-build` workflow. It holds the parent's stages, records, review, undo and publishing.                                                                                                                                                  |
| `bindGuards/`        | Attaches the guards<sup>G11</sup> to a Magpie process and runs them around each prompt, including time and turn limits. It calls the three directories below.                                                                                                  |
| `safety/`            | Reads each shell command and file edit before it runs, then decides whether to ask the person for consent.                                                                                                                                                     |
| `checkpoint/`        | Scans the project's files and keeps private copies of them. A build uses it to detect changed files and to undo a fix.                                                                                                                                         |
| `guards/evidence/`   | Runs the declared checks<sup> G6</sup> and records each result in a private file. The build parent<sup> G4</sup> reads that file to verify a step<sup>G23</sup>.                                                                                               |

</small>

## 3. Shape of the solution

`magpie --magpie-build <plan-id>` starts the **build parent<sup> G4</sup>**: the process the
person sees. It owns the saved records, the terminal, and every decision. It
never talks to the model itself. For that it starts **build children**, which
are further Magpie processes launched with a hidden flag, speaking to the parent
over private pipes.

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 330, 'nodeSpacing': 110, 'rankSpacing': 110}}}%%
flowchart TD
  P["Build parent<br/>magpie --magpie-build<br/>records, terminal,<br/>every decision"]
  B["Build child<br/>runs tasks, fixes<br/>and check runs<br/>under the existing guards"]
  R["Review child<br/>read-only, new for each review round"]
  G["git and gh<br/>writes only after the person confirms"]
  P -->|"writes one<br/>step, sends<br/>one prompt"| B
  B -->|"sends back one<br/>status naming<br/>its evidence"| P
  P -->|"sends criteria,<br/>results and diff"| R
  R -->|"returns proposed<br/>findings"| P
  P ---->|"publishes a confirmed<br/>pull request"| G
```

> _The model runs only inside the two children. Git is written only from the
> parent, on the lowest edge._

A **step<sup>G23</sup>** is the unit that everything else is built from. It is either one
prompt to the model (a **model step**) or one run of checks<sup>G6</sup> with no model request
(a **measurement step<sup> G16</sup>**), each with its own list of checks. A
**declared check** is a command that the person listed when planning, such as
`node --test`. A build runs these stages in order, each made of steps:

1. A starting run<sup> G22</sup> of every declared check<sup> G6</sup>, before any model request.
2. The plan's tasks, one conversation in one build child<sup> G3</sup>.
3. A run of every declared check<sup> G6</sup> after the last task.
4. Up to two review rounds<sup> G20</sup>, each followed by fixes.
5. A final run of every declared check<sup> G6</sup> and of the command of every fix that was kept.
6. Preparation of a pull request, which a separate confirmation publishes.

The stages depend on each other in that order. §4 gives the rule for which
checks<sup>G6</sup> a task must pass, §5 how one step<sup>G23</sup> is run and verified<sup>G25</sup>, §6 how the saved
record lets a build continue, §7 the review, and §8 publishing. §9 is separate:
it moves existing code so that planning and building can both use it.

## 4. A check that plan tasks link must pass after the last task that links it

This section covers the first rule the build applies: which declared checks<sup> G6</sup> must
pass after each task of the plan (tasks are numbered T1, T2 and so on). In an
approved plan<sup> G2</sup>, every acceptance criterion<sup> G1</sup> is linked by at least one task
to a check or to a manual step<sup> G14</sup>. A test-first plan makes "all checks
pass after every task" impossible, because its first task writes a test that
fails on purpose.

**File: `birds/magpie/src/delivery/schedule/scheduleHelpers/scheduleHelpers.ts`**

```typescript {4-9}
export function planChecksForTask(options: ...): TaskCheckPlan {
  ...
  const isGating = (check: Check): boolean => {
    const lastIndex = linkedIds.findLastIndex((ids) => {
      return ids.has(check.id);
    });
    return lastIndex === -1
      ? passedAtStart.has(check.id)
      : lastIndex <= taskIndex;
  };
  ...
}
```

`linkedIds` holds, for each task in plan order, the IDs of the checks<sup>G6</sup> that the
task links. A **gating<sup>G10</sup>** check must pass for the task to count. A check that a later task
still links is only **measured<sup>G15</sup>**: run, recorded, and allowed to fail. A check
that no task links gates every task if it passed before the build started, so
a task cannot silently break it.

Take a plan with two tasks, where T1 writes a failing test and T2 makes it pass,
and three declared checks<sup> G6</sup>:

| Check   | Linked by | Before the build | After T1                         | After T2            |
| ------- | --------- | ---------------- | -------------------------------- | ------------------- |
| `unit`  | T1 and T2 | passes           | measured<sup>G15</sup>, may fail | gates<sup>G10</sup> |
| `types` | no task   | passes           | gates<sup>G10</sup>              | gates<sup>G10</sup> |
| `lint`  | no task   | fails            | not run                          | not run             |

The run after the last task, and the final run, run all three. Only `lint` may
still fail there, because no task linked it and it already failed. A failing `lint` still matters, because §8 refuses to offer a pull request while any declared check<sup> G6</sup>
fails, so the person has to repair `lint` and resume before anything can be
published.

The same file also decides what the build's final report and the pull request
say about each acceptance criterion<sup> G1</sup>: a criterion counts as
**verified<sup>G25</sup>** only when it has at least one link
and every link is a declared check<sup> G6</sup> that exited 0 in the final run. A criterion
with a manual step<sup> G14</sup> is never marked verified, because Magpie did not perform
it.

## 5. The parent runs each step in a child and verifies the result itself

This section covers how one step<sup>G23</sup> from §3 is carried out. The difficulty is that
the build child<sup> G3</sup> that runs the model also runs the checks<sup>G6</sup>, so the child's own
report of the result is not enough.

### 5.1 One step, from the parent's side

The parent does not read the model's text to learn what happened, and it does
not take the child's "passed" on its own. The child names its evidence, and the
parent reads that evidence and scans the files again. A
**ledger<sup>G13</sup>** is the private file in which the guards<sup>G11</sup> record every check<sup>G6</sup> result of
one run. A **snapshot<sup>G21</sup>** is a private copy of the project's files, taken before
the model may change them.

The diagram and the six headings below are the six actions of one build
step<sup>G23</sup>, seen from the parent; "step 1" to "step 6" number those actions.

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 420}}}%%
flowchart TD
  A["1. Parent marks its saved files as out of date"]
  B["2. Parent writes step.json: step number, kind, checks"]
  C["3. Parent scans the files and compares them with the last saved ones"]
  D["4. Child reads step.json, snapshots,<br/>runs checks and the model,<br/>then reports an outcome and its ledger's SHA-256"]
  E["5. Parent scans again, reads the ledger, and checks that Git did not move"]
  F["6. Parent saves the step and the new files in one write"]
  A --> B --> C --> D --> E --> F
```

> _Only action 4 runs in the child. Everything that decides whether to believe it
> runs before or after, in the parent._

#### Step 1. `_startStep`

It saves `isTreeSaved: false` before anything runs. If the process is killed at
any later point, the next resume knows that the saved files may be stale, and
lists differences as made by an unknown source.

#### Step 2. `writeStepFile`

The parent writes `step.json` into the build's private folder. For example
(values are illustrative):

```json
{
  "version": 1,
  "buildId": "1f1f...",
  "nonce": "9a02...",
  "stepNumber": 3,
  "kind": "model",
  "checks": [{ "id": "unit", "command": "node --test" }],
  "declarationDigest": "4c7e..."
}
```

The checks<sup>G6</sup> travel in a file, not in the prompt, because one child serves every
task and each task has different checks. The nonce is fresh for each child, and
the step<sup>G23</sup> number must be exactly one more than the last, so a child cannot run a
stale file.

#### Step 3. `captureTreeState`

The files must still be what the previous step<sup>G23</sup> left. If they are not, a person or
a command left running by the model changed them in between, nobody can tell
which, and the build stops instead of adopting the change.

#### Step 4. `BuildConversation.sendStep`

The child loads the checks<sup>G6</sup> named by the file and runs them once before the model
sees anything. A model step<sup>G23</sup> then gets the prompt, and after the model finishes,
the guards<sup>G11</sup> run the checks again and allow at most two repair attempts. A
**measurement** step sends a command instead of a prompt, so no model request
happens. In both cases the child sends one `settled` status with an outcome<sup>G17</sup>, the
ID of the run, and the hash of its ledger<sup>G13</sup>.

#### Step 5. `findStepProblem`

The parent stops the build if any of these is true:

| What the parent compares                                                  | A problem looks like                                                    |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| The outcome<sup>G17</sup> with the step<sup>G23</sup> it wrote            | `omitted` for a step<sup>G23</sup> that had checks<sup>G6</sup>         |
| The ledger's<sup>G13</sup> hash with the hash in the status               | The ledger<sup>G13</sup> changed after the step<sup>G23</sup> ended     |
| The ledger<sup>G13</sup> with its own folder, run and checks<sup>G6</sup> | The ledger<sup>G13</sup> belongs to another list of checks<sup>G6</sup> |
| The files now with the files the checks<sup>G6</sup> last saw             | A check<sup>G6</sup>, or a process it left behind, wrote a file         |
| Git now with Git at the start of the build                                | `Git HEAD changed during T2.`                                           |

The fourth row has one exception. When a fix from the review (§7) did not pass,
its files may have changed after its checks<sup>G6</sup> ran, because all of them are put back
anyway.

#### Step 6. `_saveStep`

The step's<sup>G23</sup> record and the files after it go into `build.json` together. A fix
(§7) adds its pending undo<sup> G18</sup> to the same write, so a crash cannot separate a
rejected result from the instruction to undo it.

### 5.2 What a step saved as verified proves, and what it does not

A step<sup>G23</sup> that is saved as `verified` means that the named commands exited 0 on
exactly the files that were then saved. It does not mean that the commands test
the right thing. The ledger<sup>G13</sup> is also written by Magpie's own code in the child,
so this design protects against a model that claims success, a check<sup>G6</sup> that writes
files, and files changed by a command that is still running. It is not a defence against a modified
Magpie.

### 5.3 A build refuses commands that change Git or publish

The model's `bash` calls, the declared checks<sup> G6</sup>, and the commands of review
findings<sup>G8</sup> may read Git but not write it, so that the only commit is the one in §8. The shell
parser that the guards<sup>G11</sup> already use takes a new `build` policy. A matching
command is refused **before** any consent question<sup> G5</sup> (§10.3, menu B), so nobody
can approve one by reflex.

| Command                                                                    | What a build does with it                                                                                                     |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `git status`, `git diff`, `git log` and eleven other read-only subcommands | Allows them, except with an option that writes a file or starts another program, such as `git diff --output` or `git grep -O` |
| Every other `git` subcommand, including `git branch` and `git stash list`  | Refuses                                                                                                                       |
| `gh`, `glab`, `hub`                                                        | Refuses, even to read                                                                                                         |
| `npm publish`, `cargo publish`, `docker push` and similar                  | Refuses                                                                                                                       |

The policy follows wrappers and package runners, so `env git push` and
`npx npm@latest publish` are refused too. It reads command text and is not a
sandbox: a script such as `bash release.sh` can still move Git. The parent's
comparison after each build step<sup>G23</sup> (§5.1, step 5) catches a moved branch, commit or
index afterwards, but it cannot see what a script sent over the network.

Ordinary coding sessions and planning do not use this policy. Their existing
safety tests change only in how they call the parser.

## 6. A stopped build resumes where it left off and shows hand edits first

This section covers what §5 saves, and how a later command continues from it.
Every build lives in `builds/<id>/build.json` under Magpie's private home. It
holds the plan's identity, the Git state at the start, every step<sup>G23</sup>, each task's
status (pending, built, or done), review rounds<sup> G20</sup>, accepted edits and the reason
for a stop.

```mermaid
%%{init: {'state': {'nodeSpacing': 110, 'rankSpacing': 90}}}%%
stateDiagram-v2
  [*] --> running: a new build starts
  running --> stopped: a problem or<br/>an interruption
  stopped --> running: resume
  running --> ready: tasks, review and<br/>final run finish
  stopped --> closed: close
  ready --> running: resume
  ready --> published: the person confirms<br/>the prepared pull request
  ready --> closed: close
```

> _Only a `ready` build can be published, and a resume clears the saved pull
> request and its digest<sup>G7</sup> before it prepares them again._
>
> **Diagram key**
>
> |               |                                                               |
> | ------------- | ------------------------------------------------------------- |
> | **running**   | The build is new or resumed, and has not finished or stopped. |
> | **stopped**   | A problem or an interruption ended the run.                   |
> | **ready**     | Tasks, review and final run are finished.                     |
> | **published** | The confirmed pull request has been opened.                   |
> | **closed**    | The person ended the build without a pull request.            |

The next stage is computed from the record alone, by `findNextStage()`: a
pending undo<sup> G18</sup> first, then the starting run<sup> G22</sup>, the tasks, the post-task run, the
review, the fixes, the final run and the preparation of the pull request (the
hand-off<sup>G12</sup>, §8). It reads no clock and no file, so a resumed build decides what an
uninterrupted one would. The starting run is finished
once every declared check<sup> G6</sup> has an exit code. The run after the last task and the
final run are finished only if their required checks passed, so resuming cannot
skip a failed one. Finished tasks
are not repeated; the new conversation is told which ones are done.

Before anything continues, a resume refuses a plan that is no longer the
approved one, and a branch, commit or index that moved. It then finishes
a pending undo<sup> G18</sup>, if there is one, and compares the files with the last saved ones. If any differ, it lists every added, changed and
deleted path. A terminal offers **Stop here** first (§10.3, menu C), and a script must pass
`--accept-changes`. Accepting is one write that saves the new files, removes the
final results and the old pull request, and sets `isRerunDue`. Every declared
check<sup> G6</sup> then runs again before the model is asked anything. The write uses a flag
and not a timestamp, so neither a crash nor a corrected clock can lose the
obligation.

One build at a time may work in a folder. A lock file<sup> G9</sup> named after the folder's
device and inode holds the build ID and process ID, and a lock whose process has
exited is taken over.

## 7. A review finding is fixed only if its command fails first and passes after

This section covers what happens after the last task, when the checks<sup>G6</sup> pass but
may not be enough. A review child<sup> G19</sup> reads the changes and may report up to four
**findings<sup>G8</sup>** per round<sup>G20</sup>. Each finding must carry a file, line and quoted text that
the reviewer actually read, and one command that fails because of the problem.
The reviewer cannot run commands or change files. Its diff is built from the
starting run's<sup> G22</sup> snapshot<sup>G21</sup> and holds at most 64 KiB in total, never only a part of one file's
changes; files left out are named so it can read them. The file copies behind that diff sit in
`builds/<id>/review-diff/` and are deleted afterwards.

```mermaid
%%{init: {'state': {'nodeSpacing': 200, 'rankSpacing': 90}}}%%
stateDiagram-v2
  [*] --> proposed: the reviewer reports it
  [*] --> unverified: bad citation or command
  proposed --> unverified: the command does not fail, or the finding repeats an earlier one
  proposed --> reproduced: the command exits 1 to 125
  reproduced --> fixed: the fix is verified<br/>and kept
  reproduced --> open: the fix is rejected and undone, or an earlier fix ran out of time or turns
  reproduced --> unverified: the command passes<br/>before the fix starts
```

> _A finding<sup>G8</sup> reaches the model for a fix only through `reproduced`, so a claim
> without a failing command changes no file._
>
> **Diagram key**
>
> |                              |                                                                |
> | ---------------------------- | -------------------------------------------------------------- |
> | **proposed**                 | The reviewer reported it, and its command has not been judged. |
> | **reproduced**               | Its command failed, so a fix may be tried.                     |
> | **fixed**                    | The fix was verified<sup>G25</sup> and kept.                   |
> | **open**                     | The command failed, and no fix for it was kept.                |
> | **unverified<sup>G24</sup>** | The problem could not be shown.                                |

Each fix runs in a child of its own. Its checks<sup>G6</sup> are the finding's<sup>G8</sup> command, which
must fail before the model starts, then every declared check that currently
passes, then the commands of fixes already kept. A finding can therefore add one
command to eight declared checks and up to seven earlier fixes, which is why the
ledger<sup>G13</sup> code now accepts 16 checks while a person may still declare only 8.

**File: `birds/magpie/src/delivery/runDelivery/runFixStage/runFixStage.ts`**

```typescript {5-7,15}
export async function runFixStage(options: ...): Promise<void> {
  ...
  const result = await _runFixStep(options);
  const { outcome } = result.step;
  if (outcome === "verified") {
    return _keepFix(options);
  }
  if (outcome === "not-reproduced") {
    await settleFinding({
      ...
      status: "unverified",
    });
    return;
  }
  await undoRejectedFix(options);
}
```

Any other result that is not verified<sup>G25</sup> rejects the fix, and what the fix changed is undone. A lost child or an interruption never
reaches the highlighted undo: `_runFixStep` stops the build and keeps the files
as partial work, because nobody judged them.

A second round<sup>G20</sup> happens only if the first kept a fix, and there is never a third.
A finding<sup>G8</sup> in the second round that repeats one already shown to fail (the same
command, or the same file, quoted text and criterion<sup>G1</sup>) is marked unverified<sup>G24</sup> without
running its command; the round's other findings are still handled. When a fix uses
up its time or turn budget, the review ends and the findings not yet tried stay
open.

### 7.1 Undo restores the files from the fix's snapshot, not from Git

A Git restore would also throw away the finished tasks, which are uncommitted.
`undoFix()` puts back every file that differs between the scans before and after
the fix. An edit that a person made while the fix ran is therefore undone too,
and stays only in the copy made by item 3. It works in this order:

1. Every file must be as the fix left it, or already as before it. Any other content is someone's edit, and the undo stops.
2. The snapshot<sup>G21</sup> must hold an intact copy of every file to restore.
3. The fix's versions are copied to `builds/<id>/undone/<finding>/`, so nothing is destroyed.
4. Added files are removed and older versions are written back, each checked again just before the write.
5. A new scan must equal the state from before the fix.

If any of these fails, nothing more is written, and the stop message lists what
the person has to restore by hand, naming the snapshot<sup>G21</sup> and the copies. The undo can be run again after a
crash. It does not cover ignored files, installed dependencies, links, file
owners or timestamps, because snapshots do not hold them.

## 8. Publishing needs the person to confirm one exact pull request

This section covers the end of a build, and the only part of the change that
writes to Git or reaches GitHub.

### 8.1 When a build offers a pull request, a draft, or nothing

After the final run the parent writes `handoff.json`: the title, description,
new branch name, base, remote, and the list of files with their hashes.
Preparing it reads local files and Git only. It uses no network and runs no
`gh`. The file holds no time, so preparing the same thing twice gives the same
bytes, and their SHA-256 (the **digest<sup>G7</sup>**) is what the person confirms.

| Situation                                                                                                                                                                                                                                                                                          | Offered                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| A declared check<sup> G6</sup> fails or has no result, or something is missing: a repository, a checked-out branch, a commit, a GitHub remote that does not push to another GitHub repository, a known base branch, `gh`, or a changed file                                                        | Nothing, with a reason and a fix for each   |
| Something is unproven: an unverified<sup>G24</sup> criterion<sup>G1</sup>, an open or unverified finding<sup>G8</sup>, an incomplete review, a plan without checks<sup>G6</sup>, files the build changed that already had uncommitted edits, or uncommitted files that the pull request leaves out | A draft pull request that lists the reasons |
| None of these                                                                                                                                                                                                                                                                                      | A pull request                              |

Only files that changed since the build started go in, including hand edits that
the person accepted. A file that was ignored before the
build stays out even if the build changed the ignore rules, because it can be a
person's private file. Code writes the title and description from the records
and replaces private folders and IDs. In the description it quotes every text that
a model or person wrote as inline code, so that text cannot mention a user or close
an issue. The title, which is also the commit message, is the goal as plain text,
cut to 72 characters.

### 8.2 Publishing runs four Git and GitHub actions and saves its progress around each

`--open-pr <digest>`, or choosing to open it from the menu (§10.3, menu A),
takes the folder lock<sup> G9</sup> and requires that the build is `ready`, the digest<sup>G7</sup> matches the saved file,
and the plan is unchanged. Then four actions run. Each one is saved as `started` before it runs and `done` after it, in
`publication.json`, so the same command can be run again after any failure.

```mermaid
flowchart TD
  A["1. git switch -c magpie/...<br/>after preparing the pull request again"]
  B["2. git commit --only, with the confirmed file list"]
  C["3. git push --set-upstream of this one branch"]
  D["4. gh pr create,<br/>unless an open one already has this commit"]
  A --> B --> C --> D
```

> _There is no force, amend, merge, reset, hook bypass or switch back anywhere
> in the sequence._

#### Step 1. `_ensureBranch`

Before the first write, the pull request is prepared again from the current
files and Git, and must have the same digest<sup>G7</sup>. A changed remote, base, push
address or new uncommitted file therefore publishes nothing. A later run that
finds its own branch already checked out skips this, and relies on the commit
and push conditions below.

#### Step 2. `_ensureCommit`

`git commit --only` takes the confirmed paths from a file, each marked literal,
so whatever else the person had staged stays staged and out of the commit. New
files are first announced to Git with `git add --intent-to-add`, because `--only`
accepts no file that Git does not know. The person's own hooks and signing run. If a commit with the right parent and files
already exists, it is taken over.

#### Step 3. `_ensurePush`

A hook can change files or the commit, so the push waits until the commit has
the confirmed parent, files and content, and the working files are still those
of the final run. Otherwise nothing is pushed, and Magpie never repairs a commit.

#### Step 4. `_ensurePullRequest`

It first looks for an open pull request with this commit and base, which covers
a run that died after `gh` succeeded but before the address was saved. Once the
address is saved, the build is `published`.

### 8.3 Why running the command again creates no second commit or pull request

Each action looks at what exists before it acts: an existing branch is used only
if this build made it, an existing commit is recognized, a repeated push changes
nothing, and an existing pull request is adopted. Once the commit exists, a plain
`--resume` is refused, because going back to building would work on a branch that
already holds the result.

## 9. Planning and building share their record and child process code

This section is a move of existing code, plus two prompt lines found by running
planning on the real model. It does not depend on §4 to §8.

| Shared code                                      | What both workflows get                                                                  | Where it was                           |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| `birds/magpie/src/privateRecords/`               | Private folders, update lock, atomic writes, the marker left after an uncertain write    | `planning/store/`                      |
| `birds/magpie/src/rpcChild/`                     | Starting a Magpie child with a minimal environment, message framing, deadlines, shutdown | `planning/conversation/`               |
| `birds/magpie/src/guards/bindGuards/pinnedMode/` | Hooks that keep a child in one mode: no session switch, no direct shell, same folder     | The planning guard<sup>G11</sup> hooks |

Each store now names which record collection it uses, `plans` or `builds`, and
each collection lists the only file names it may hold. The existing planning
store and conversation tests are not edited by this change, which is the
evidence that planning behaves as before.

A process launched with the hidden build flag is pinned to build mode, the same
way a planning child is pinned to planning: any later session in that process is
refused.

The two prompt changes tell the planning model that an option label holds at
most 120 characters, and that exclusions belong in `spec.exclusions` and never
in a task. Both rules were already enforced by the parser. Two live runs failed during
planning before the prompt stated them: the first on an option label that was blank or longer than 120 characters,
the second most likely on exclusions placed in a task.

## 10. Interface changes

The change is visible only in the terminal and on GitHub. Screens that need a
running build were not captured, because they need a model server and none
could be started while this document was prepared; where noted below, the text was produced by the branch's own
formatting functions from made-up values.

### 10.1 The new command

Real output of `magpie --magpie-build --help`, shortened after the usage lines:

```text
Magpie build: carry out an approved plan task by task, and check every step.

Usage:
  magpie --magpie-build <plan-id> [--base <branch>] [--remote <name>] [--non-interactive]
  magpie --magpie-build --resume <build-id> [--accept-changes] [--base <branch>] [--remote <name>] [--non-interactive]
  magpie --magpie-build --resume <build-id> --status
  magpie --magpie-build --resume <build-id> --open-pr <handoff-sha256> [--non-interactive]
  magpie --magpie-build --resume <build-id> --close
...
```

Real output for a plan that does not exist, with the status icons removed. The
exit code is 1 and nothing goes to standard output:

```text
magpie --magpie-build: No saved plan 00000000000000000000000000000000 exists. Start a new planning run with --magpie-plan.
  Run `magpie --magpie-build --help` to see how builds work.
```

A command that succeeds prints one JSON object on standard output, except `--help`
and `--version`, which print plain text there. Progress,
questions and the report go to standard error.

The progress log prints one line for each stage, check<sup>G6</sup> result and tool call of
the model. These lines are made up, in the format the code prints:

```text
… Running every declared check before the first task...
…   unit: exit 0
… T1: Write a failing test for impossible dates
…   read date.mjs
…   write date.test.mjs
… T1 is built. None of its checks was due yet.
… Measuring the checks that T1 prepares...
…   unit: exit 1
… T2: Return null for an impossible date
…   edit date.mjs
…   bash node --test
…   unit: exit 0
… T2 is built, and its checks pass.
```

### 10.2 The final report and the pull request it offers

Formatter output from made-up values: a build whose one finding<sup>G8</sup> could not be
fixed. Long IDs and the command are shortened with `...`, and the private
records line and part of the description are left out.

```text
Build 1f1f... is ready.
Goal: Make parseDate reject impossible dates
Tasks:
  T1: done, no checks were due
    Files: date.test.mjs
  T2: done, checks passed
    Files: date.mjs
Criteria:
  C1: verified: parseDate returns null for a date that does not exist
Checks:
  unit: exit 0 at the start, exit 0 at the end
Review:
  Round 1: ended. No fix from this round was kept.
Findings:
  R1F1: open: parseDate accepts February 31 (date.mjs:4)
    Reason: These checks did not pass after the fix: unit (exit 1).
Draft pull request to confirm:
  Title: Make parseDate reject impossible dates
  Into: main of example-owner/example-repo (remote origin)
  New branch: magpie/make-parsedate-reject-impossible-dates-1f1f1f1f
  A draft, because:
    These problems are still open: R1F1.
  Files:
    modified date.mjs
    added date.test.mjs
  Description:
    Goal: `Make parseDate reject impossible dates`

    ## Open problems

    - R1F1: `parseDate accepts February 31` at `date.mjs:4`
      - Command: `node -e "..."`
      - Expected: `null`
      - Observed: `a date in March`
  ...
    | C1: `parseDate returns null for a date that does not exist` | Check `unit` | Verified |
  Digest: 3b3b...
Continue with: magpie --magpie-build --resume 1f1f... --open-pr 3b3b...
```

C1 reads `verified` while R1F1 is open: the check<sup>G6</sup> passes and the
criterion<sup>G1</sup> is still not met. That is why an open finding<sup>G8</sup> makes the pull request a
draft.

### 10.3 The three questions a terminal asks

A wireframe of the menus. The first choice is the one selected when the menu
opens, so Enter alone never allows, accepts or publishes anything.

```text
(A) What should happen with this build?
      > Leave as is
        Open draft pull request
        Close without a pull request

(B) Allow this command?
      > Refuse
        Allow

(C) Go on with these changes?
      > Stop here
        Accept these changes

Key
  A  After the report of a ready build. The middle choice reads "Open pull
     request" for a non-draft, and is absent when nothing can be offered.
  B  When a command needs consent. No answer within 60 seconds refuses it.
  C  On resume, under the list of changed files.
```

The list above menu C names every changed path. The resume code printed this one
from made-up files, with the build ID shortened:

```text
… Files that changed since build 1f1f... stopped:
…   added date-helpers.mjs
…   changed date.mjs
…   deleted old-notes.md
```

## 11. Decisions

The first eleven choices were put to the maintainer as questions. The reason
given for each is the one recorded with the recommendation in
`docs/superpowers/specs/2026-12-23-magpie-m7-delivery-workflow-design.md`, and
the maintainer added none. The "reverse if" clauses are this document's own.

- **A build shows a progress log, not a full chat screen.** Rejected: a chat screen, or slash commands. One path serves terminals and scripts, as planning does; reverse if people need to steer the model during a task.
- **All tasks of a plan share one conversation.** Rejected: a fresh conversation per task, which re-reads slowly. Reverse if real plans run out of context.
- **Git is written only after the person confirms.** Rejected: a commit per task, or only preparing commands. A stopped build then leaves no commits behind; reverse if people want to review task by task in Git.
- **A fix for a review finding<sup>G8</sup> is undone when its checks<sup>G6</sup> do not pass.** Rejected: stop and keep the files. One bad fix should not end the run or leave broken code; reverse if the undo proves unreliable.
- **A check<sup>G6</sup> that tasks link to their acceptance criteria<sup> G1</sup> must pass after the last task that links it.** Rejected: after every task that uses it, which forbids test-first plans (§4). Reverse if an early task's break in a linked check is often found too late to repair.
- **An unproven criterion<sup>G1</sup> or finding<sup>G8</sup> makes the pull request a draft, and a failing declared check<sup> G6</sup> blocks the pull request.** Rejected: offering only when everything is verified<sup>G25</sup>, or always with labels. Plans with manual checks can still ship. Reverse if drafts are often merged with their listed reasons unread.
- **The command of a review finding<sup>G8</sup> runs in the real project.** Rejected: a temporary copy, which lacks installed dependencies and reports false failures. Reverse if finding commands often change project files and stop builds.
- **Hand edits can be accepted after being shown.** Rejected: refusing and planning again, so that a one-line fix does not cost a planning run. Reverse if accepted hand edits often reach pull requests by mistake.
- **Uncommitted files are allowed at the start and flagged.** Rejected: requiring a commit, which would force committing broken work after a stop. Reverse if pull requests often carry or miss uncommitted work by mistake.
- **A review finding<sup>G8</sup> whose command failed and that stays unfixed makes a draft pull request that lists it.** Rejected: blocking publication, because the model wrote the command and may be wrong. Reverse if the commands of reported findings are rarely wrong in real runs.
- **The commit is an ordinary commit on a new branch.** Rejected: building it in the background, which would skip the person's hooks and signing. Reverse if people's hooks or signing often change the commit and stop the push.

Two more choices follow. The first is visible in the change itself. The second
covers two questions that were asked after two failed live runs, recorded in the
same file:

- **The build parent<sup> G4</sup> judges each step<sup>G23</sup> from the recorded check<sup>G6</sup> results, its own file scans, and Git.** Rejected: trusting the child's status alone. A false "passed" would then reach the pull request. This would change only if the model no longer ran in the process that runs the checks.
- **Two live planning failures were each fixed in the prompt before running again.** Rejected: running or resuming once more without a change, and leaving the live run as failed. The first choice went against the recommendation and the second followed it. No reason is recorded for either. Reverse if the same planning failure recurs with the added prompt line.

## 12. Deliberately not handled

- **Outside the scope:** merging, releases, hosts other than GitHub, forks, several pull requests per plan, changing a plan during a build, typing to the model during a task, skipping the review, and a second review model.
- **Command refusals are not a sandbox.** Scripts, `npm version`, `npm unpublish`, `changeset publish`, hidden command names such as `$TOOL push`, and some Docker-family commands are not recognized.
- **Older gaps in ordinary and planning sessions** remain: a command continued with a backslash can run without a question, and `git diff --output` is not treated as a write. They are recorded for a later change.
- **A check<sup>G6</sup> can pass while compiled or generated files it needs are missing from the commit,** because ignored files never go in.
- **Git filters such as LFS may write objects** while files are compared, before anything is confirmed.
- **The new branch name is made from the goal as written,** so private text in a goal is not replaced there.
- **The push names the branch, not the checked commit,** and an existing remote branch of that name is moved forward if the commit follows from it.
- **A pull request from a fork with the same branch name and commit could be taken for this build's,** because the lookup does not ask whether it is cross-repository.
- **Some stops need a repair by hand:** a leftover `.lock` in a build's folder blocks reading it, and a check<sup>G6</sup> or command that moves Git makes every resume refuse until Git is put back.
- **A wrong finding<sup>G8</sup> command makes a wrong fix.** Magpie proves that the command failed and then passed, not that it asks the right thing.

The one complete run on the real local model reached a published pull request to
a local repository with a stand-in for `gh`. Its review kept a wrong fix: a date
in year 99 came back as a date in 1999. The pull request was not a draft and
called the affected criterion<sup>G1</sup> verified<sup>G25</sup>.

## 13. Open questions

This choice is not settled. Merging this change as it is chooses the option
marked "No action required".

1. **Should the pull request description list the findings<sup>G8</sup> that the build fixed?**
   - **Recommendation:** Yes, after merging. In the one real run the wrong change came from a fix, and the description names only open and unverified<sup>G24</sup> findings<sup>G8</sup>, so a reviewer on GitHub is not told that a review-driven edit exists.
     - **Required after merging:** The author files a ticket to add a fixed-findings<sup>G8</sup> section, with each title and command, to the description.
   - **Alternative:** Keep the description short. The fix is part of the diff, and the terminal report lists it.
     - **No action required.** The description already leaves fixed findings<sup>G8</sup> out.
   - **Alternative:** Add the section before merging, because the first real pull requests are the ones most likely to hold a bad fix.
     - **Required before merging:** The author extends `birds/magpie/src/delivery/handoff/handoffTextHelpers/handoffTextHelpers.ts` and its test.

<div style="page-break-before: always"></div>

## Appendix A. Manual testing

<small>

1. From a checkout of the branch, install the dependencies.

   ```sh
   pnpm install
   ```

2. Start Ollama with the model Magpie is locked to, `inkling-2-mini-128k`, and confirm that `gh` is on your `PATH`.
3. Set a throwaway Magpie home and project outside the checkout.

   ```sh
   CHECKOUT="$PWD"
   TRY="$(cd "$(mktemp -d)" && pwd -P)"
   export MAGPIE_HOME="$TRY/home"
   mkdir -m 700 "$MAGPIE_HOME"
   mkdir "$TRY/project" && cd "$TRY/project"
   ```

4. Create the project. The remote is a placeholder, so nothing can be published to it.

   ```sh
   git init -b main
   printf '%s\n' 'export function parseDate(text) {' '  return new Date(text);' '}' > date.mjs
   git add date.mjs && git commit -m "start"
   git remote add origin https://github.com/example-owner/example-repo.git
   git update-ref refs/remotes/origin/main HEAD
   git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
   ```

5. Ask for a plan that does not exist. Expect exit code 1 and `No saved plan`.

   ```sh
   node "$CHECKOUT/birds/magpie/src/main.ts" --magpie-build 00000000000000000000000000000000
   ```

6. Plan the goal with one declared check<sup> G6</sup>.

   ```sh
   node "$CHECKOUT/birds/magpie/src/main.ts" --magpie-plan \
     --magpie-checks '[{"id":"unit","command":"node --test"}]' \
     --goal 'Make parseDate return null for a date that does not exist, with a test'
   ```

7. Answer the questions, approve the plan, and note the 32-character plan ID.
8. Build it, replacing `<plan-id>`. Expect each task to be followed by the results of the checks<sup>G6</sup> due for it (a task with none due says so), and the last task by a run of every declared check. The review runs once, after all tasks, with a second round<sup>G20</sup> only if the first kept a fix. A final run of the checks and a report follow.

   ```sh
   node "$CHECKOUT/birds/magpie/src/main.ts" --magpie-build <plan-id>
   ```

9. At **What should happen with this build?** choose **Leave as is**, and note the build ID.
10. Run `git log --oneline` and `git branch`. Expect only the `start` commit and only `main`.
11. Edit a file by hand.

    ```sh
    echo "// edited by hand" >> date.mjs
    ```

12. Resume without accepting. Expect a refusal that lists `date.mjs`.

    ```sh
    node "$CHECKOUT/birds/magpie/src/main.ts" --magpie-build --resume <build-id> --non-interactive
    ```

13. Resume and accept. Expect the check<sup>G6</sup> to run again and, if a pull request can be offered, a new digest<sup>G7</sup>. If the menu appears again, choose **Leave as is**, so the build is still open for the close that follows.

    ```sh
    node "$CHECKOUT/birds/magpie/src/main.ts" --magpie-build --resume <build-id> --accept-changes
    ```

14. Close the build. Expect the state `closed` and your files unchanged.

    ```sh
    node "$CHECKOUT/birds/magpie/src/main.ts" --magpie-build --resume <build-id> --close
    ```

15. Optional, and it creates a real branch and pull request: repeat with `origin` set to a throwaway GitHub repository that you own and that already has your `main` branch pushed to it. Then run the `Continue with:` command from the report, with `node "$CHECKOUT/birds/magpie/src/main.ts"` in place of `magpie`.
16. Publishing without any network has its own tests, which use a local bare repository and a stand-in for `gh`. From the checkout, run:

    ```sh
    pnpm --filter @avandar/magpie exec vitest run src/delivery/__tests__/cliPublish.integration.test.ts
    ```

</small>

<div style="page-break-before: always"></div>

## Appendix B. Glossary

<small>

| Term                                                                   | Meaning                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** Acceptance criterion (acceptance criteria, criterion, criteria) | One statement in an approved plan<sup> G2</sup> of what must be true when the work is done. Tasks link it to a declared check<sup> G6</sup> or to a manual step<sup> G14</sup>. |
| **G2** Approved plan                                                   | The saved list of tasks, acceptance criteria<sup> G1</sup> and checks<sup>G6</sup> that a person approved after `magpie --magpie-plan`. A build carries it out.                 |
| **G3** Build child                                                     | A further Magpie process that the build parent<sup> G4</sup> starts to run the model or the checks<sup>G6</sup>.                                                                |
| **G4** Build parent                                                    | The `magpie --magpie-build` process the person sees. It keeps the records, asks the questions and decides what counts.                                                          |
| **G5** Consent question                                                | The terminal prompt that asks whether Magpie may run a risky command or edit.                                                                                                   |
| **G6** Declared check (check, checks)                                  | A command, such as `node --test`, that the person listed when planning. It passes when it exits 0.                                                                              |
| **G7** Digest                                                          | A fingerprint (SHA-256) of the prepared pull request. The person confirms this value, so only exactly what was shown gets published.                                            |
| **G8** Finding                                                         | A problem the review child<sup> G19</sup> reports, with the file, line, quoted text and a command that should fail because of it.                                               |
| **G9** Folder lock (lock file)                                         | A file that stops two builds from working in the same folder at once.                                                                                                           |
| **G10** Gating (gates, gate)                                           | Said of a declared check<sup> G6</sup> that must pass for a task to count.                                                                                                      |
| **G11** Guards (guard)                                                 | Magpie's built-in code around each prompt that asks consent for risky commands, keeps file copies and runs the checks<sup>G6</sup>.                                             |
| **G12** Hand-off (handoff)                                             | The end of a build where the pull request is prepared and saved, without yet writing to Git or GitHub.                                                                          |
| **G13** Ledger                                                         | The private file in which the guards<sup>G11</sup> record every check<sup>G6</sup> result of one run.                                                                           |
| **G14** Manual step (manual steps)                                     | Something a person does by hand to confirm an acceptance criterion<sup> G1</sup>. Magpie does not perform it.                                                                   |
| **G15** Measured                                                       | Said of a check<sup>G6</sup> that is run and recorded after a task but is allowed to fail, because a later task still links it.                                                 |
| **G16** Measurement step                                               | A step<sup>G23</sup> that only runs commands, with no request to the model.                                                                                                     |
| **G17** Outcome                                                        | The result a step<sup>G23</sup> ends with, such as verified<sup>G25</sup>, or omitted when it had no checks<sup>G6</sup> to run.                                                |
| **G18** Pending undo                                                   | A saved instruction to remove a rejected fix, which a resumed build carries out before anything else.                                                                           |
| **G19** Review child                                                   | A read-only Magpie process, new for each review round<sup> G20</sup>, that reads the changes and reports findings<sup>G8</sup>.                                                 |
| **G20** Review round (round, rounds)                                   | One pass of the review and the fixes for what it found. A build has at most two.                                                                                                |
| **G21** Snapshot                                                       | A private copy of the project's files, taken before the model may change them.                                                                                                  |
| **G22** Starting run                                                   | The run of every declared check<sup> G6</sup> before the model is asked anything.                                                                                               |
| **G23** Step                                                           | One prompt to the model, or one run of checks<sup>G6</sup>, with its own list of checks and a saved result.                                                                     |
| **G24** Unverified                                                     | Not proved: said of a criterion<sup>G1</sup> without passing commands for all its links, and of a finding<sup>G8</sup> whose problem could not be shown.                        |
| **G25** Verified                                                       | Proved by commands that exited 0: said of a build step<sup>G23</sup> and of an acceptance criterion<sup> G1</sup>. It does not mean the commands test the right thing.          |

</small>
