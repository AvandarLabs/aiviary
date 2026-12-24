# Read-only planning and draft approval in Magpie

<small>Prepared December 23, 2026</small>

<small>

> <table border="0">
> <tr><th colspan="2">Files</th><th colspan="2">Lines</th></tr>
> <tr><td>Changed (total)</td><td>200</td><td>Insertions (+)</td><td>37,866</td></tr>
> <tr><td>Added</td><td>171</td><td>Deletions (-)</td><td>643</td></tr>
> <tr><td>Deleted</td><td>0</td><td>Net change</td><td>+37,223</td></tr>
> </table>

</small>

## 1. Purpose

Suppose a developer asks Magpie to plan a fix for a date parser that accepts February 30. Before implementation starts, the developer needs to review how callers will receive errors, which files would change, and how to verify the fix. In an ordinary coding session, Magpie can investigate with tools and edit files in the same session. The planning command saves a draft<sup>G5</sup> for separate review and records the developer's decision.

This change:

- Adds an opt-in planning command with interactive and scripted resume paths (§4).
- Records the eligible workspace files<sup> G6</sup> for later comparison and can include prior check results as history (§5).
- Limits the planning child<sup> G13</sup> to eligible file<sup> G6</sup> reads (§6).
- Accepts completed model replies and checks that their citations match files the child<sup>G13</sup> read (§7).
- Saves human choices and joins the resulting specification and implementation tasks in one review (§8).
- Records one explicit decision on the saved draft<sup>G5</sup> and stops after approval (§9).

<div style="page-break-before: always"></div>

## 2. Background technical context

```text
packages/core/
birds/magpie/
├── extensions/magpieModelLock.ts        (changed)
└── src/
    ├── main.ts                          (changed)
    ├── guards/
    │   ├── bindGuards/                  (changed)
    │   ├── checkpoint/                  (changed)
    │   └── evidence/                    (changed)
    ├── planning/                        (new)
    └── runtime/
        └── bindSession/                 (changed)
```

<small>

| Unit                   | What it is                                                                                                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`        | Shared bird launcher code. Magpie uses its `runBird` launcher for ordinary sessions and planning children.                                                                                                                             |
| `magpieModelLock.ts`   | Magpie's model-lock extension. It binds the session guards<sup>G10</sup> inside the launched agent.                                                                                                                                    |
| `main.ts`              | The Magpie command entry point. It routes planning invocations to the planning controller and other launches through `runBird`.                                                                                                        |
| `bindGuards/`          | Installs the run-time controls on the agent's tool calls and turns. The planning child<sup> G13</sup> uses its read-only branch.                                                                                                       |
| `checkpoint/`          | Captures and scans working files for Magpie's run guards<sup>G10</sup>. Planning reuses its scanner and tree identity helpers.                                                                                                         |
| `evidence/`            | Records declared check<sup> G2</sup> results for coding runs in a private ledger. Planning can read a prior run's records as historical baseline<sup> G11</sup> information.                                                           |
| `planning/`            | Coordinates the planning child<sup> G13</sup>, checks its replies, saves the draft<sup>G5</sup> and records the developer's decision.                                                                                                  |
| `runtime/bindSession/` | Sets up the child<sup>G13</sup> session under a process-wide owner. The planning guard<sup>G10</sup> waits for that session to be ready, and the owner retains the first startup failure so the process keeps blocking model requests. |

</small>

## 3. Shape of the solution

The planning command owns the workflow and its data. It launches a separate locked Magpie process for exploration<sup>G7</sup> and drafting<sup>G5</sup>, and uses the private plan directory to continue a run across invocations. The child<sup>G13</sup> supplies model replies and file-read results. The parent verifies those results, accepts human answers, and writes the draft or decision. For status, the controller reads the saved records. Before recording a decision, it also checks the current workspace against the saved plan.

```mermaid
sequenceDiagram
  participant user as Developer
  participant parent as Planning command
  participant worker as Isolated Magpie child
  participant store as Private plan directory
  user->>parent: Start or resume a Magpie plan
  Note over parent: Validate inputs<br/>and pin the workspace
  parent->>worker: Send exploration or draft prompt
  Note over worker: Explore and draft<br/>through guarded file reads
  worker->>parent: Return settled reply and file reads
  parent->>store: Save checked progress or draft
  store->>parent: Supply verified draft for review
  parent->>user: Present saved draft for review and decision
  user->>parent: Send explicit decision for the saved draft
  parent->>store: Save checked decision
```

> _The planning command owns both the human decision and the store writes. The child<sup>G13</sup> can contribute a draft<sup>G5</sup> through the conversation._

## 4. The planning command owns terminal prompts and resume actions

The first argument decides whether Magpie starts the planning controller or uses the regular launcher. When `main.ts` sees a leading `--magpie-plan`, including malformed equals-sign forms, it loads `runPlanning` on demand. This lets the parser report a planning error before anything can enter coding mode. The nested child<sup>G13</sup> launch uses the regular isolated launcher in RPC mode with a separate, internal flag. Planning help and version return before workspace setup or model launch.

### 4.1 Goal and depth determine which questions the user receives

In an interactive terminal, the controller asks for an omitted goal and depth. It offers **full<sup>G9</sup> (default)** for an approach comparison followed by up to two clarifications<sup>G3</sup>. **standard<sup>G17</sup>** asks up to three clarifications and can produce a draft<sup>G5</sup> with zero questions.

**PDF capture.** Magpie goal prompt and planning depth menu.

> _When stdin and stderr are terminals and both values are omitted, Magpie asks for the goal and then opens the depth menu with full<sup>G9</sup> highlighted._

When stdin or stderr is not a terminal, or when the caller passes `--non-interactive`, the caller supplies the goal and the depth defaults to full<sup>G9</sup>. The controller returns the saved run ID when questions remain. In `runResumePlan`, `--answers` can save a partial batch, `--assume-defaults` resolves the remaining questions, and `--status` reads back the current state. If a resume action still needs drafting<sup>G5</sup>, it launches a fresh guarded<sup>G10</sup> child<sup>G13</sup> for that stage.

### 4.2 The terminal review and JSON result come from the same saved plan

The controller uses `createReviewFromSavedPlan` to build both outputs from verified saved records. Magpie writes prompts, the review, and recovery instructions to stderr. It escapes display control characters in model text, filenames, and check commands. A successful planning stage, decision or status command writes one version-1 JSON result to stdout. Help and version write plain text. A cancelled or failed command exits nonzero with empty stdout, including the case where the process is interrupted after a decision has committed. The error directs the caller to the saved run when recovery is available.

## 5. Each plan records the eligible workspace files and optional prior check results for later comparison

Before the model can explore, the parent needs a way to recognize the workspace again on resume. `createPlanningScope` uses the launch-layout helpers in `guards/safety/` to establish the planning scope<sup> G14</sup>. The resulting `WorkspaceScope` gives the controller and the read-only checkpoint scanner the same canonical working directory and Git boundaries. It checks that the Magpie home and the workspace or Git administration roots do not overlap before creating missing private directories. A resume lookup does this with directory creation disabled. Both Git probes and file enumeration use a bounded environment with filesystem monitors disabled.

### 5.1 A rescan includes paths that were visible when planning started

`scanPlanTree` asks the existing checkpoint scanner for eligible working files<sup> G6</sup>, then uses the existing evidence system's tree-row and hashing helpers to record the workspace without saving recovery blobs or starting a guard<sup>G10</sup> run. The tree binding<sup> G18</sup> records working-directory and Git root identities, a digest of eligible rows and check declarations<sup> G2</sup>, paths retained for later rescans, and counts of omissions from the scan. The prompt uses a separate list of whole, lexically readable names. Its 16 KiB budget counts each name’s UTF-8 bytes plus one byte between names. A filename can be part of the binding even when it is absent from that listing.

For example, if `src/date.ts` is present when planning starts, later adding it to ignore rules cannot erase it from the comparison. The initial path is retained, so the rescan can still account for it and detect a subsequent content change. Planned targets also get a live check. Existing paths must still be eligible, and proposed new files must have safe existing ancestors.

### 5.2 A prior check run must match the plan's tree and declarations

When a caller names an M5 run<sup> G12</sup> with `--baseline-run`, `loadBaseline` checks the private manifest and ledger against the requested workspace and declared checks<sup> G2</sup>. It requires the first pass to have completed every declared check with the same workspace digest before and after each check. It verifies any retained files containing complete check output. It compares that pass's tree digest to a fresh scan using the source run's inputs. The stored baseline<sup>G11</sup> pins directory and file identities as well as the manifest and ledger bytes.

| Check pass in the source run                              | What the planner can infer                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Attempt 0 on the matching tree reports `dates` exit 1     | The check failed on that tree in the prior run. The planning prompt can include the check ID and historical exit status. |
| A later repair reports `dates` exit 0 on a different tree | The success belongs to the repaired tree. It cannot stand in for attempt 0 during baseline<sup>G11</sup> validation.     |

The review can show the exact declared commands for a human. The model receives safe check IDs and historical summaries. Planning reads that history without rerunning commands or publishing a new M5 result.

## 6. The child executes only reads authorized for one tool call

After the parent pins the workspace, the locked model extension verifies the internal planning launch and calls `bindGuards` to install the planning guard<sup>G10</sup> branch and its `read` override. It refuses mixed evidence mode and session replacement. Magpie keeps the existing provider tool schemas so the same locked model and prompt contract apply. The planning guard blocks edit, write, shell, recall, and unknown tool calls before they can enter the ordinary consent and checkpoint path. The existing runtime, wall-time, turn-count and repetition gates still apply.

### 6.1 Admission checks the requested path and execution checks the opened file

The planning guard<sup>G10</sup> and the read override share a one-use ticket. `admitPlanningRead` issues it only after checking the arguments, the file's current eligibility, its real path and file identity, and that the current planning prompt has not ended. The override consumes the ticket for the same call ID and arguments before opening the file. It verifies the opened handle, checks the file's eligibility and path again, and supplies stock paging and rendering through that handle.

```mermaid
flowchart TD
  request["Child requests a tool call during a live planning prompt"]
  admit{"Read arguments and eligible file identity pass admission?"}
  deny["Guard refuses the tool call"]
  ticket["Planning read consumes the matching one-use ticket"]
  opened{"Opened file and live workspace checks still match?"}
  refuse["Read closes the handle and refuses the file"]
  bytes["Stock reader obtains bytes from the verified handle"]
  request --> admit
  admit -->|"Admission fails"| deny
  admit -->|"Admission passes"| ticket
  ticket -->|"Open without following symlinks"| opened
  opened -->|"Opened file or workspace check fails"| refuse
  opened -->|"Opened file and workspace checks pass"| bytes
```

> _The guard<sup>G10</sup> checks the name the model requested and the reader verifies the file it actually opened. The second check refuses a file whose open handle fails to match the ticket. Reading through that handle prevents the pathname from redirecting subsequent reads._

For `read({path: "src/date.ts", offset: 11, limit: 2})`, an eligible file<sup> G6</sup> with enough lines yields lines 11 and 12 through the stock reader. If the file is replaced before open, the named file or the opened inode fails the ticket check. Replaying the same tool call ID cannot consume the ticket again. Once reading starts, the handle stays attached to the opened file even if its pathname changes. Another process can still modify that file in place. The override closes the handle on success or failure and strips image blocks marked unsupported by the model before RPC serialization. The ordinary directory redirect is disabled for the planning child<sup> G13</sup>.

## 7. The parent accepts settled replies and checks citations against fresh files

The read restriction limits what the child<sup>G13</sup> can open. The parent still needs to decide when a turn has finished and whether a finding<sup>G8</sup> has backing in the workspace.

### 7.1 A model reply becomes usable only after the child settles the prompt

Before the parent can check citations, the child<sup>G13</sup> protocol gives it separate signals for startup, a started prompt, the candidate answer, and completed guard<sup>G10</sup> settlement<sup>G16</sup>. Readiness and settlement use version-1 planning status messages. The run ID, correlation token, working directory, and prompt ordinal bind each status to the child and its turn. For ordinal 1, the parent's first prompt must receive its started acknowledgement, a normal final assistant message, one matching guard settlement status, and `agent_settled` with `aborted === false`.

```mermaid
stateDiagram-v2
  state "Starting child and waiting for planning readiness" as Startup
  state "Ready and idle between prompts" as Idle
  state "Collecting one prompt and its settlement signals" as Prompt
  state "Closing pipes and awaiting process exit" as Closing
  [*] --> Startup
  Startup --> Idle: Matching readiness status
  Idle --> Prompt: Parent sends next prompt
  Prompt --> Idle: Answer and matching clean settlement
  Startup --> Closing: Startup fails or is cancelled
  Prompt --> Closing: Protocol fault or cancellation
  Idle --> Closing: Conversation ends or child fails
  Closing --> [*]: Child reaped
```

> _The controller sends prompts only from the ready state and only accepts the answer when the turn settles. Failure and cancellation converge on child<sup>G13</sup> cleanup._

#### Step 1. `openConversation`

The launcher starts the child<sup>G13</sup> with private pipes and waits for readiness from the installed planning guard<sup>G10</sup> before it can send a prompt. The parent bounds frame and startup diagnostic sizes so malformed or stalled streams can fail through the same cleanup path. A generic child response cannot establish that the read policy is active.

#### Step 2. `dispatchRpcEvent`

The dispatcher accepts a started acknowledgement for that prompt, collects the normal final candidate and correlated read results, and releases both only when the matching guard<sup>G10</sup> and engine settlement<sup>G16</sup> conditions hold. New turn or tool activity invalidates the candidate where it can no longer be the final text. An apparent answer followed by a tool call therefore cannot survive as the completed reply.

### 7.2 The controller verifies citations after the child reply settles

After the conversation releases the reply and its read results, the parent uses both to verify the exploration<sup>G7</sup> findings<sup>G8</sup>. For each prompt, the tracker retains at most 256 read results under a 4 MiB budget that counts UTF-8 path and line bytes plus one byte per line. The controller decodes the exploration record with `parseExploration`. It then uses `verifyFindings` to check each citation against the latest covering eligible text read. It then opens only the cited eligible paths afresh, decodes them in bounded chunks, and checks the cited lines. For a finding about `src/date.ts:1` with excerpt `return null`, the read must cover line 1, the visible line must contain that excerpt, and the freshly opened file must have the same complete line. A moved excerpt or a read result that was truncated before the target line fails the check.

### 7.3 Settlement and file checks establish different facts about a finding

Prompt settlement<sup>G16</sup> ties the final reply to the current turn in the child<sup>G13</sup> process. The correlated tool result records which line was visible to the model. The fresh file read checks that the visible line still matches the file at that location. Together the checks bound what Magpie can present as a grounded finding<sup>G8</sup>. The claim that the cited text is relevant still belongs to the plan reviewer.

## 8. Human answers and model output become a reviewable draft

Once findings<sup>G8</sup> pass verification, the controller saves the exploration<sup>G7</sup> record. For full<sup>G9</sup> depth, that record includes an approach question, and it may include clarifications<sup>G3</sup>. The question menu preserves the model's option IDs even when it moves a recommendation to the top. At **Dismiss (assume recommended B)**, for instance, the saved choice is B with an assumption source and the original reason.

**PDF capture.** Full-depth Magpie finding and approach question.

> _The terminal shows the cited line, the consequences of each approach, and the recommendation's change condition before requesting an answer._

### 8.1 An invalid answer batch cannot partially update the plan

`applyAnswers` validates the entire flat map against outstanding questions and valid option IDs before it returns any new resolutions<sup>G15</sup>. With Q1 recommending B and Q2 offering A or B, `{"Q1":"dismiss","Q2":"A"}` yields Q1/B with source `dismissed` and Q2/A with source `explicit`. If Q2 is set to C, the batch produces no update. The terminal submits one answer at a time and saves it before moving on, so cancellation preserves answers already accepted. The scripted `--assume-defaults` action records each remaining recommended option with source `defaulted`.

### 8.2 The controller derives verification coverage from the draft's task links

A completed answer set supplies the second prompt. Both model replies must be strict, bounded version-1 JSON records with no extra fields. `parseDraft` validates criterion and task IDs, proposed file paths and verification links<sup> G19</sup>. Each criterion needs a task link to a caller-declared check<sup> G2</sup> ID or a manual procedure with an expected result. In the example, task T1 links criterion C1 to a manual procedure that calls `parseDate('2026-02-30')` and expects an invalid-date result. The review reports that manual procedure as unverified. Coverage<sup>G4</sup> is evidence that the plan names a verification method for each criterion, while check results have their own provenance.

**File: `birds/magpie/src/planning/runPlanning/runPlanningDraftHelpers.ts`**

```typescript {5-11}
export async function draftAndPublishOnConversation(
  options: Readonly<DraftOnConversationOptions>,
): Promise<SavedPlan> {
  ...
  await options.conversation.close();
  assertNotAborted(options.signal);
  const drafted = await publishDraft({
    scope: options.scope,
    expected: options.plan,
    draft,
  });
  ...
}
```

`draftAndPublishOnConversation` waits for a clean child<sup>G13</sup> exit before `publishDraft` can freeze the spec and plan. This keeps a valid-looking response from entering the review if the child fails during shutdown. The controller binds the requested goal, depth, chosen approach and assumptions to the saved records.

**PDF capture.** Read-back Magpie review for a pending standard-depth plan.

> _This separate standard<sup>G17</sup>-depth run had no questions or baseline<sup>G11</sup>. The review relates the criterion, task, file target and manual check while leaving the check unverified._

## 9. The private decision record identifies the exact saved draft

The draft<sup>G5</sup> is useful for approval only when the parent can re-open the same bytes. The store holds `progress.json`, `draft.json` and `decision.json` under `<MAGPIE_HOME>/plans/<id>/`. It uses private directories and regular files, strict parsing, single-link reads and identity checks. Progress can advance under an exclusive per-run lock. The store publishes each draft and decision record once. Progress records the draft's file identity and the SHA-256 of its exact bytes, allowing the controller to check that it reopened the saved draft. These planning records are stored separately from the existing coding session and evidence files, so the existing readers for those files can still read them.

```mermaid
stateDiagram-v2
  state "Questions or drafting still owed" as Questions
  state "Saved draft awaits a human decision" as Pending
  state "Recorded approval" as Approved
  state "Recorded decline" as Declined
  state "Store refuses access after ambiguous publication" as Blocked
  [*] --> Questions: Valid exploration is saved
  Questions --> Pending: All answers and checked draft saved
  note left of Pending
    Leaving pending or inspecting using status
    keeps the draft pending.
  end note
  Pending --> Approved: Explicit approval of matching digest
  Pending --> Declined: Explicit decline
  Questions --> Blocked: Store write cannot be reconciled
  Pending --> Blocked: Store write cannot be reconciled
```

> _A pending draft<sup>G5</sup> survives leaving the menu. Once a decision is saved, status can still read it as history._

### 9.1 The approval gate checks the draft and the workspace again

In a terminal, **Review decision** starts at **Leave pending**. The controller discards queued input before opening a menu, and cancellation is separate from selecting an option. A non-interactive draft<sup>G5</sup> exits pending and prints an approval command with the digest. The caller can inspect the draft with `--status`, then decide with `--approve <draft-sha256>` or `--decline`. The re-read draft digest must match the digest provided for approval.

**PDF capture.** Magpie scope limits, draft checksum and decision menu.

> _The terminal shows the saved draft's<sup>G5</sup> digest and next command above the decision menu. The menu highlights Leave pending._

#### Step 1. `decidePlan`

The decision code takes the run lock and validates the saved pending state and draft<sup>G5</sup> identity before staging the decision record. The staged file is synchronized to disk. The caller-supplied digest lets the store check that the draft matches what the user reviewed.

#### Step 2. `_validateAndSubmitExclusiveLink`

After the final workspace, target and optional baseline<sup>G11</sup> revalidation, the decision code rechecks the reviewed progress and draft<sup>G5</sup> file identities and confirms the decision path is absent. The store then checks the staged file's identity and bytes, the held lock, and cancellation. It then submits a filesystem link from the staged file to the decision's final path, which must be absent for the link to succeed.

**File: `birds/magpie/src/planning/store/storePublishHelpers.ts`**

```typescript {6-7,9,15-17}
async function _validateAndSubmitExclusiveLink(
  options: Readonly<SubmitExclusiveLinkOptions>,
): Promise<void> {
  ...
  try {
    await options.beforeLink?.();
    await assertStagedPlanTempFile(options);
    ...
    if (options.signal?.aborted) {
      throw new Error(
        `Planning ${options.filePrefix} cancelled before publication.`,
        { cause: options.signal.reason },
      );
    }
    options.lock.markAmbiguous(`${options.filePrefix}-publish`);
    submitted = true;
    linkPromise = options.io.link(options.tempPath, options.targetPath);
  } catch (error: unknown) {
    ...
  }
  ...
}
```

The order matters because the workspace validation can take time. Re-reading the staged file after it catches a substitution during that wait. Checking cancellation immediately before link submission gives the command a defined commit boundary. Exclusive publication protects an already-named decision from replacement. A failed comparison or cancellation before link submission leaves the draft<sup>G5</sup> pending when the store can verify and remove the staged file.

#### Step 3. `unlinkPublishedPlanTempFile` and `_syncAndVerifyPublishedFile`

After the link, `publishExclusivePlanFile` verifies that both names still refer to the staged inode before removing the temporary name. It then syncs the directory and verifies the final file's identity and size. The decision code reads back the saved records and checks them against the decision it wrote. If the operation becomes ambiguous, the store can retain a blocking marker and require a new run. If the decision committed and output was interrupted, `--status` can recover the saved verdict. An interrupted terminal process alone cannot establish whether a decision was written.

### 9.2 An approval receipt remains history when the workspace changes

Status reconstructs an approval receipt<sup> G1</sup> only when the saved approved decision and its referenced draft<sup>G5</sup> agree. It can still show that decision after the working tree changes. A pending review remains inspectable after workspace changes. Before recording a decision, the controller rescans the current workspace and compares its tree digest with the saved plan. It also checks each draft target and any pinned historical baseline<sup> G11</sup>. A future workflow that starts implementation must require an intact approved receipt for the exact draft, call `revalidatePlan` to compare the current workspace with that saved plan, and run fresh checks for the implementation.

## 10. Terminal and scripted interfaces

Sections 4, 8 and 9 show the real CLI under a controlled model fixture. The terminal surfaces correspond to the same saved state used by scripted invocations. A successful non-interactive exploration<sup>G7</sup> with unanswered questions returns `"state": "questions"` and puts a resume command in `nextCommand` with the actual run ID and the recommended options for every outstanding question. A pending draft<sup>G5</sup> returns `"state": "pending"` and a `draftSha256`. Only an approved result includes a `receipt`.

## 11. Decisions

- **Planning uses one command to own prompts and decisions across terminal and scripted use.** A separate TUI command and headless adapter would split that interface. Revisit this if the planning command can no longer serve both modes.
- **The decision is bound to the exact bytes of a private, resumable draft<sup>G5</sup>.** The design rejected in-memory review with a separate export for scripts so a script could approve exactly what a person reviewed. Revisit this if a future approval interface can preserve that link across separate invocations.
- **Planning loads historical check results from attempt zero of the named run.** The design rejected executing fresh checks in a sandboxed copy to avoid shell side effects and another isolation dependency. Revisit this if checks can run with equivalent isolation and their results can be tied to the same workspace and declarations.

## 12. Deliberately not handled

The workspace scan rejects an eligible file<sup> G6</sup> set above 10,000 files or 100 MiB of cumulative bytes. Scans observe the tree at particular times. Concurrent external changes can fall between rescans, and the working-file digest does not certify ignored untracked files, dependencies, Git refs or index state. The store also depends on identity checks around path-based filesystem calls and retains a residual race at those syscall boundaries.

Planning ends at decision recording. The approval receipt<sup> G1</sup> carries no check result for the proposed changes, and the command starts no build. A supervised live canary at the reviewed revision passed its mechanical checks but failed its review of the generated plan. One task asked to preserve a line while changing the function on that line. Its verification links<sup> G19</sup> passed schema validation. Deciding whether a task's wording is actionable still takes human review.

At the reviewed revision, `pnpm check` exited 1. Its Magpie suite passed 1,126 of 1,132 tests. Four failed by timeout, one exceeded a timing assertion, and one failed the wire fixture's timeout assertion. All six affected files passed when run individually. A separate script run at the reviewed revision passed 351 of 353 tests. The two failing isolation-matrix cases also failed at the comparison base. The Harbor run at the reviewed revision passed all 11 tests.

<div style="page-break-before: always"></div>

## Appendix A. Manual testing

<small>

1. From the repository root, use Node 22.19 or newer and install the workspace dependencies. The live steps require the local Ollama server and the prescribed Magpie model documented in `docs/magpie-runtime.md`. The focused fixtures below supply scripted model replies and can run without a live model.
   - **Before this change.** Magpie passed the planning flag through the ordinary launcher.
   - **Now.** The planning help lists planning and resume actions and exits before contacting Ollama.

   ```sh
   pnpm install
   pnpm magpie --magpie-plan --help
   ```

2. In the same shell, create a small disposable workspace and a sibling private Magpie home. Keep the checkout path in `repo` so you can launch its code from the fixture workspace.

   ```sh
   repo="$PWD"
   demo="$(cd "$(mktemp -d)" && pwd -P)"
   mkdir -m 700 "$demo/workspace" "$demo/home"
   mkdir "$demo/workspace/src"
   printf '%s\n' 'export function parseDate() { return null }' > "$demo/workspace/src/date.ts"
   export MAGPIE_HOME="$demo/home"
   cd "$demo/workspace"
   ```

3. In a terminal, run the command below. Enter the goal at **What would you like Magpie to plan?** and choose **full<sup>G9</sup> (default) - compare approaches, then up to 2 clarifications<sup>G3</sup>** at **Select planning depth**. Check the cited finding<sup>G8</sup> against `src/date.ts` and check that the first question compares approaches.

   ```sh
   node "$repo/birds/magpie/src/main.ts" --magpie-plan > "$demo/interactive.json"
   ```

   > Read src/date.ts and cite line 1. Plan how to reject impossible dates without adding timezone parsing.

4. Select **Dismiss (assume recommended …)** for the approach question, then answer any remaining clarification<sup>G3</sup> questions. Verify the review shows the assumed option and the reason, criteria, tasks, file targets, coverage<sup>G4</sup>, and a draft<sup>G5</sup> SHA-256. At **Review decision**, accept the highlighted **Leave pending** with Enter. Confirm the saved draft exists and the decision file is absent.

   ```sh
   run_id="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).runId' "$demo/interactive.json")"
   test -f "$MAGPIE_HOME/plans/$run_id/draft.json"
   test ! -e "$MAGPIE_HOME/plans/$run_id/decision.json"
   node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state' "$demo/interactive.json"
   ```

   The last command prints `pending`.

5. Read the draft<sup>G5</sup> back and capture its digest. Inspect the criteria and verification links<sup> G19</sup> before approving. Run the approval and status commands and check that both JSON results show `approved` and carry the same receipt. Confirm the source file is unchanged. These resume actions work without Ollama.

   ```sh
   node "$repo/birds/magpie/src/main.ts" --magpie-plan --resume "$run_id" --status > "$demo/status.json"
   draft_sha="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).draftSha256' "$demo/status.json")"
   node "$repo/birds/magpie/src/main.ts" --magpie-plan --resume "$run_id" --approve "$draft_sha"
   node "$repo/birds/magpie/src/main.ts" --magpie-plan --resume "$run_id" --status
   cat src/date.ts
   ```

6. From the checkout root, exercise the saved-draft<sup>G5</sup> drift and default terminal choice through the controlled fixtures. The drift case must refuse approval without a decision. The queued input case must leave the draft pending and restore the terminal flags.

   ```sh
   cd "$repo"
   pnpm --filter @avandar/magpie test src/planning/__tests__/cliPlanning.standardAndDrift.integration.test.ts -t 'rejects forged model approval'
   ```

   ```sh
   pnpm --filter @avandar/magpie test src/planning/__tests__/cliPlanning.pty.integration.test.ts -t 'discards keys typed during drafting'
   ```

7. Exercise the read-only child<sup>G13</sup> and historical check behavior with their focused fixtures. The first test file checks watched workspace changes, invalid citations, and startup refusals. The second checks that prior results are loaded as history and rejects a later green completion when its tree differs from attempt zero.

   ```sh
   pnpm --filter @avandar/magpie test src/planning/__tests__/cliPlanningSafety.zeroWrite.integration.test.ts
   ```

   ```sh
   pnpm --filter @avandar/magpie test src/planning/__tests__/planningBaseline.cli.integration.test.ts
   ```

</small>

<div style="page-break-before: always"></div>

## Appendix B. Glossary

<small>

| Term                                                                                    | Meaning                                                                                                                                                                             |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** Approval receipt                                                                 | The saved evidence that a developer approved a particular draft<sup>G5</sup>. Status can show it later even if workspace files have changed.                                        |
| **G2** Check declaration (declared check, declared checks)                              | A check identified by the caller, including its ID and command, that the planner may reference when describing how to verify a task.                                                |
| **G3** Clarification                                                                    | A question the planner asks the developer to resolve an uncertainty before producing the draft<sup>G5</sup>.                                                                        |
| **G4** Coverage                                                                         | The draft's<sup>G5</sup> mapping from each acceptance criterion to at least one task and a named check or manual verification procedure. It does not mean those checks have passed. |
| **G5** Draft                                                                            | The saved specification and implementation tasks presented to the developer for review and a decision.                                                                              |
| **G6** Eligible working files (eligible file, eligible files, eligible workspace files) | Workspace files that pass Magpie's planning scope<sup> G14</sup> and safety rules for scanning or reading. The rules exclude protected paths and impose scan limits.                |
| **G7** Exploration                                                                      | The planning stage in which the child<sup>G13</sup> examines workspace files and returns cited findings<sup>G8</sup> and questions.                                                 |
| **G8** Finding                                                                          | An observation returned by the planning child<sup> G13</sup> with a file path, line and excerpt that the controller checks against a read and the current file.                     |
| **G9** Full                                                                             | The planning depth that asks for an approach choice followed by up to two clarifications<sup>G3</sup>.                                                                              |
| **G10** Guard                                                                           | A runtime control that checks or limits what a Magpie agent may do, including which files a planning child<sup> G13</sup> may read.                                                 |
| **G11** Historical baseline (baseline)                                                  | Check results from attempt zero of a named earlier coding run, used as context when that pass completed on a stable tree that matches the current workspace.                        |
| **G12** M5 run                                                                          | An earlier Magpie coding run that records declared check<sup> G2</sup> results and workspace evidence in a private ledger.                                                          |
| **G13** Planning child (child)                                                          | A separate locked Magpie process that explores files and proposes planning responses under read-only guards<sup>G10</sup>.                                                          |
| **G14** Planning scope                                                                  | The workspace and Git boundaries the planning controller establishes before scanning files and recording a plan.                                                                    |
| **G15** Resolution                                                                      | A saved answer to a planning question, including whether the developer selected it or accepted a recommended default.                                                               |
| **G16** Settlement                                                                      | The completion signals the controller requires from the child<sup>G13</sup> and its guards<sup>G10</sup> before accepting a response to a planning prompt.                          |
| **G17** Standard                                                                        | The planning depth that permits up to three clarification<sup>G3</sup> questions and does not require an approach comparison.                                                       |
| **G18** Tree binding                                                                    | The saved description and digest of the workspace scope, eligible file<sup> G6</sup> rows and check declarations<sup> G2</sup> that the controller compares with later scans.       |
| **G19** Verification link                                                               | A connection in a task from an acceptance criterion to a declared check<sup> G2</sup> ID or a manual procedure with an expected result.                                             |

</small>
