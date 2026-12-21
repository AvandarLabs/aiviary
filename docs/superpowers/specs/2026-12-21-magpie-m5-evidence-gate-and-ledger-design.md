# Magpie M5 evidence gate and ledger

[Roadmap M5](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m5-evidence-gate-and-ledger)
• Decision D29 • Base `1f48173e527fd9c54a2bd879ef56161a902c41dd`

Magpie may report verified completion only when it ran every declared check
successfully against the same current working files and saved the evidence.
A model's answer, a tool call it made, a baseline pass or an earlier run
cannot establish success. One [M4 run](../../magpie-runtime.md#m4-run-binding-budgets-and-settlement-hand-back)
is one task, from prompt through final settlement.

## Approaches

D29 selects explicit checks and one gate inside the existing guard binding.

- A single pi extension flag carries all commands. A file adds executable
  input that can change during work. One compound command loses individual
  results. Pi 1.8.0 keeps just the last value of a repeated flag.
- Pi's pre-settlement hook can return evidence to the same conversation.
  Checking at every turn or `agent_end` runs ahead of automatic recovery.
  Restarting pi would split checkpoint ownership and reset budgets.
- M4 already covers dirty working files, untracked files and plain folders.
  Git HEAD and the index miss work. A private index needs a second scanner.
- A private append-only ledger survives interruption and `--no-session`.
  Transcript entries alone depend on session persistence. Rewriting the
  entire ledger after each check adds unnecessary I/O.

Keep the work inside `birds/magpie` and its documentation. Preserve the M3
model and admission policy, extension order, stock prompt with the current
addendum, tools, discovery rules and isolated launch. Leave core, legacy, M2
fixtures and goldens untouched. No plan discovery, review, rollback, publishing,
new models or benchmark campaign. Keep declaration validation, check execution,
identity and ledger policy small and separate from hook wiring. The builder
chooses their file boundaries and test seams.

## Declaring checks

```sh
magpie --magpie-checks='[{"id":"unit","command":"pnpm test"},{"id":"types","command":"pnpm type-check"}]' -p 'Fix the parser'
```

Register `magpie-checks` as a string in the existing lock extension. Read
`pi.getFlag` once values are bound at session start. Keep pi's argument
handling, including `--`. Only the caller supplies declarations. Never
discover checks in project files, load defaults, interpret model output or
let the session modify the list. Apply the launch selection to each run in the
canonical launch cwd. Refuse to execute it after a switch to another cwd.

- Validate the whole JSON array with Zod before running anything. Allow up
  to eight strict objects, distinct IDs matching `[A-Za-z0-9_-]{1,48}` in full
  and distinct single-line commands of at most 2,048 UTF-8 bytes each. Reject
  blank or control-bearing values and obvious placeholders such as `true`,
  `:`, `exit 0`, or standalone `echo` and `printf`. Preserve command bytes
  and order. Reject the entire invalid declaration with a safe fix example.
- Omission means ordinary unchecked use. Reject an explicit empty list
  before work because it requests verification without providing a check.
  Both are unverified. Neither forces a checkpoint solely for M5.
- Use trusted, local, noninteractive checks that leave the measured files
  alone and return meaningful exit codes. The caller owns relevance and
  trusts the programs and any project scripts they invoke, including edits
  to those scripts. No shell heuristic proves coverage. Never put secrets
  in argv or check output.

## One run, one baseline

Extend `bindGuards` after `bindSession` in the existing registration order.
Keep one run's baseline promise, candidate verdict, attempt and repair counts
with its M4 state. Preserve the original timer from `before_agent_start` and
its first-`agent_start` fallback.

1. At the first awaited `agent_start`, before the first provider request,
   validate the selection and await the run's `ensureWorkspace` and
   `ensureCheckpoint` for declared checks. Open the ledger and run the
   baseline once. Record every ordinary exit, including pre-existing
   failures. Enable work after a complete stable baseline. Nonzero exits
   consume no repairs and add nothing to the prompt. Invalid declarations
   or unavailable, unsafe or unstable baselines abort the requested run
   before work and produce an unverified hand-back.
2. Remember the current run's last assistant stop from `turn_end`. At
   `agent_before_settle`, require `outcome === "completed"`, a final
   `stopReason === "stop"`, no pending messages or existing continuation,
   and a healthy, current, unstopped run. Pi also calls a length stop
   completed. Never certify an unrecovered truncation, error or cancellation.
3. Run the whole list again, in order, even if the baseline passed or
   nothing changed. Record all ordinary failures, including those already
   present at baseline. A stable all-zero attempt is provisional. Invalidate
   it on any further turn. If work queues during checking, defer to pi,
   discard the provisional verdict and recheck at the next eligible boundary.
   Never reset counters for steering, follow-ups, compaction or retries.
4. At `agent_settled`, drain in-flight work and use the final `aborted` flag.
   Keep the run owned and its deadline active through the final scan before
   M4 freezes the run. Recheck budget and ownership. Persist the result before
   reporting it once. A skipped boundary, interrupted pass or missing evidence
   cannot yield success. Dispose listeners, references and open files on
   settlement, replacement or shutdown. Ignore late callbacks.

## Executing a check

Use pi's exported `createBashTool(cwd).execute` directly with a unique call
ID. It runs outside normal tool hooks. Explicitly reuse M4's `authorize`,
fresh per-operation confirmation, target revalidation immediately before
execution, and `makeTimeoutSecondsFromBudget` (120 seconds or remaining wall
time, whichever is shorter). Never infer consent from the flag. Reuse pi's
process-group cancellation. Check execution consumes wall time without
manufacturing model tool calls, turn counts or progress credit.

- Run serially. Recheck ownership, cancellation, M3 health, M4 stop and
  deadline around waits. Propagate available run and session signals and
  interrupt outstanding commands on stop or disposal. At pre-settlement
  `ctx.signal` can be absent because the low-level loop ended. Escape may
  wait for bounded check work. Pi suppresses continuation on abort but can
  still commit boundary drafts. Only final settlement can authorize success.
- Validate `structuredContent.exit_code` and consistent error status. Never
  parse a pass from text. Preserve timeout, abort, denial, missing status,
  execution and storage errors distinctly. Stop an incomplete or unsafe pass
  as unverified without requesting model repairs. Catch failures inside the
  hooks because pi can log a thrown handler error and continue.
- Use the stock preview and M4's same-call update and spill validation in a
  separate `createShell` tracker so check output never replaces the model's
  last shell failure. Keep validated full-output references. Lost spills
  make evidence incomplete. Never open a path quoted only in command text.

## Workspace identity and durable evidence

Expose a read-only operation over M4's [checkpoint scanner](../../magpie-runtime.md#m4-working-file-checkpoints-and-progress).
Do not advance `observe()` or infer identity from delta counts. Compute a
SHA-256 digest over a versioned, unambiguous serialization of sorted relative
paths, presence, mode, byte size and content hashes, including tracked absences.
Retain baseline and subsequently observed paths across ignore changes.
Bind the result to canonical cwd, workspace identity, Git or plain scope,
run ID and the exact ordered declarations. Use fresh content reads even
when size and timestamps agree.

Compare scans immediately before and after each check. Adjacent checks can
share a boundary scan when no work intervenes. Require one identical tree
throughout each pass and a fresh match at settlement. Baseline and completion
can have different trees. Never combine passes. A changed tree during checks,
a race, partial read, incomparable path, Git error or M4 overflow (10,000
files or 100 MiB) invalidates the pass. Keep M4 exclusions and record the
scope and omissions. The observation covers eligible working files only.
Ignored untracked files outside retained paths, protected paths, dependencies,
links, special files, nested repositories, index and refs are outside it.
There is no filesystem lock or guarantee against transient change and revert.

Create `ledger.jsonl` exclusively at mode `0600` in the validated private
`<birdHome>/guards/run-<id>/` checkpoint directory (`0700`). Reject symlink
or identity substitutions. Append bounded versioned records in order.

| Record | Required facts                                                                                                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run    | Run ID, workspace identity and scope, manifest reference, ordered IDs and exact commands, declaration digest and start time                                                                             |
| Result | Baseline or completion, attempt, check ID, time and duration, before and after tree digests or explicit unknown, exit code or failure kind, escaped UTF-8 tail up to 4 KiB, truncation and spill status |
| End    | Verified, failed or unverified, reason, final attempt, repair count, final observed digest or unknown and time                                                                                          |

Flush evidence before publishing. A write failure, missing end, malformed
record, incomplete suite or mismatch fails closed. Never overwrite prior
history. Retain private files even with `--no-session` until manual cleanup.
Document sensitive logs and disk use alongside M4 recovery. Provide a small
typed baseline, result and freshness predicate for M6/M7. Consumers must
validate records and compare the expected run, declarations and a fresh scan
before relying on a pass. Earlier evidence is historical after a mismatch.
Never use it to skip a new run's checks.

## Repair and hand-back

For a stable nonzero completion, allow at most two repair continuations
across the run. Check the entire suite after each repair. With no other
queued work this gives one baseline and at most three completion attempts.
Additional user work consumes the same M4 budgets and grants no new repairs.

For each permitted repair return `continue: true` from `agent_before_settle`
with `entries` preserving prior drafts plus one `custom_message`.
Pi recomputes `canContinue`
after appending the message. Its initial value can be false after an
assistant response. Give each failing ID and exit a fair share of one
4 KiB UTF-8 message including framing. Label output as untrusted data,
escape controls and bidi, mark truncation or silence and request correction.
Exclude raw commands, absolute spill paths and reasoning. This is the only
added model context. Never request another turn after turn 100, after 20
unchanged tool turns or beyond the hour. Turn 100 can still pass. When
repairs run out, append no further message and hand back the last failure.

Report check status through core stderr and available TUI/RPC notifications.
Keep stdout protocol-clean and preserve assistant messages. Treat streamed
model claims as provisional. On failure give safe IDs, exits, reason, attempt
count, escaped evidence location when available and a manual next step.
Keep M3's first refusal and M4's single stop report with checks unverified.
Never emit a competing success or duplicate failure. Keep interactive modes
usable for a new prompt.

| Outcome    | Print and JSON behavior                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Verified   | Report the passing count and tree reference. Preserve existing exit status.                                                          |
| Failed     | Completion checks still fail after permitted repairs. Exit 1.                                                                        |
| Unverified | Warn explicitly on omitted checks and preserve ordinary exit behavior. An explicit empty, invalid, incomplete or stale gate exits 1. |

## Verification

Use red/green tests with temporary workspaces and controlled clocks. Extend
the existing `src/runtime/__tests__/cliFixture` minimally for the real pinned
CLI with scripted loopback responses. Run focused suites and `pnpm check`
serially with `SKIP_SKILLS_INSTALL=1`.

| Roadmap criterion       | Evidence                                                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline and completion | Prove ordering before chat and after edits, one baseline across continuations, red to green, persistent pre-existing red, mixed exits, private post-exit ledger and spills with `--no-session`.     |
| Bounded feedback        | Inspect next requests, recovery and exact exhaustion counts, forged output, multibyte bounds, denial, timeout, turn 100, queued work, cancellation during checks, replacement and M3/M4 precedence. |
| Unverified              | Missing, empty, placeholder and malformed inputs, misleading model claims, lost ledger, truncated response, clean print/JSON output and exit, fresh RPC prompt.                                     |
| Freshness               | Dirty, untracked, deleted, renamed, mode-only and same-size edits, ignore changes, plain cwd, check mutation, late drift, changed declarations, incomplete scans and untouched Git state.           |

Compare first-request prompt and declared tools to the existing contract.
Measure incremental feedback bytes and token overhead. Keep destructive and
exhaustion cases controlled. Update runtime and architecture documentation
during implementation with the contract, evidence, revision and limitations.

Run one supervised disposable cwd and `MAGPIE_HOME` canary with a declared
local assertion that fails before an edit and passes afterward. Independently
verify bytes, ledger, verdict, exit and model residency. Record any unmodified
cold refusal separately. Under D27 verify actual headroom, no competing work,
no foreign residents and the installed prescribed `inkling-2-mini-128k`
before any supervised finite 10-minute pre-warm. If unsafe, record the live
gap. Never change admission, download or unload models. Let leases expire.
