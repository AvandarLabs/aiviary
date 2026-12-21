# Magpie M4 guards and budgets

[Roadmap M4](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m4-guards-and-budgets)
• Decision D23 • Base `ccb0abc2abccd6f6618a720953b859f106601bfb`

Keep useful local coding runs moving. Interrupt repeated work, ask before a
destructive operation, and leave the person enough evidence to inspect and
recover the workspace when a run stops. A run covers one prompt through final
settlement, including automatic continuations.

## Approaches

D23 selects one binding, measured progress, selective confirmation, a private
snapshot, stock shell output limits, fixed run budgets and focused verification.

- Stacking guards or splitting them across extensions gives multiple owners of
  the same stop. One binding can distinguish a failed edit from a real change
  and let a legitimate retry through.
- Blanket denial prevents supervised recovery. A shell allowlist interrupts
  routine work. Confirm recognizable risks and always refuse protected targets.
- Pi's example `git stash create` misses untracked files and plain folders.
  A private Git index still needs a fallback. One file manifest supports both.
- Stock temporary links expire at launch cleanup. Retain the spill and keep
  pi's preview instead of parsing test output or shrinking the preview.
- A 15-minute limit can interrupt local inference and exploration. Give each
  run an hour, then return control. Automatic extensions and rollback would
  add workflow state and risk overwriting concurrent work.

## Binding and lifetime

Keep changes inside `birds/magpie` and its documentation. In `src/main.ts`
load core branding as today, then `extensions/magpieModelLock.ts`, the pinned
directory repair, and VCC 0.13.1. In the lock entry bind M4 once after
[the M3 runtime](../../magpie-runtime.md). Remove the separate vendor loop
registration. Reuse its pure text helpers without registering its handlers.
Keep policy, workspace I/O and hook wiring small and separate under `src/guards`.
The builder chooses module splits and how tests supply the clock and I/O.

Preserve pinned pi 1.8.0, local model, stock prompt with current Magpie addendum,
tool declarations, discovery restrictions and explicit inputs. Add no tools,
prompt hints, settings, thinking limits, model summaries or replacement edit
implementation. Leave core, legacy, M2 fixtures, manifests and goldens untouched.

- Begin at `before_agent_start`, falling back to the first `agent_start` if
  needed. Own one timer, checkpoint, call window and stop reason until
  `agent_settled`. Retries, steering, queued follow-ups, compaction and
  intermediate `agent_end` events never reset them.
- Record a terminal reason once, call `ctx.abort()` and block later tool
  admissions. Recheck ownership, cancellation and time after awaits. A
  `terminate` hint alone only stops an entirely terminating batch. Count
  blocks in `tool_call` because they bypass `tool_result`. Already started
  operations may finish. Measure the final state after they settle.
- Clear timers and references on settlement, replacement or shutdown. Ignore
  stale callbacks. Preserve M3's first refusal, assistant verification,
  permanent runtime latch, footer and cancellation handling. A guard stop
  expires with its run. User cancellation alone produces no budget diagnosis.

## Safety boundary

Guard model-issued `write`, `edit` and `bash` calls before execution. The
workspace is the canonical session `ctx.cwd`, even inside a larger repository.
Mirror pi file arguments (`@`, Unicode spaces, `~`, file URLs and relative
paths). Check both lexical and resolved components including the nearest
existing ancestor of new files. Respect filesystem case and component
boundaries. Refuse dangling links, ambiguous aliases and unsafe resolution.
Revalidate targets after confirmation. Apply the runtime and budget gates
first, then repetition, safety, checkpoint and final timeout checks. A failed
safety check must return a block explicitly.

| Decision | Recognized actions                                                                                                                                                                                                                                 |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refuse   | Direct mutation of the filesystem root, workspace root itself, Git metadata including linked worktree administration, Magpie home, or components `.ssh`, `.gnupg`, `.aws`, `.env` and `.env.*`. Include destructive operations on their ancestors. |
| Confirm  | Outside-workspace writes, recursive deletes, `git reset --hard`, forced `git clean`, and force pushes including leases and `+` refspecs.                                                                                                           |
| Allow    | Other ordinary calls subject to loop, checkpoint and budget checks. Existing-file rewrites and unread edits alone never require approval.                                                                                                          |

Inspect shell command positions, literal mutation targets (including both
sides of `mv`, deletes, `cp` destinations, `tee`, `touch`, `mkdir`) and output
redirects. Ignore descriptor duplication and `/dev/null` sinks. Cover quoted
paths, executable paths, combined and long flags, `env` and `sudo` prefixes,
Git global options, pipelines, lists and newlines. Quoted data alone is inert.
Deny recognized risky operations whose target or meaning is unresolved.
Refusal wins across a compound call. Require a separate approval for each
destructive operation before admitting any part of it.

Only a literal `true` from a fresh TUI or RPC `ctx.ui.confirm` authorizes
that operation. Identify the action and target with escaped, bounded text.
Deny if the action cannot be shown unambiguously. Pass the abort signal and
a timeout of at most 60 seconds or remaining run time, whichever is shorter.
Denial, dismissal, error, missing UI, print and JSON block with a short reason.
Never cache consent or infer it from launch flags.

This prevents recognizable accidents. Arbitrary programs, indirect shell
effects, concurrent filesystem races, explicitly trusted extensions and
user-entered shell escapes remain outside these guarantees. Confirmation
cannot make an external write or remote action recoverable.

## Checkpoint and progress

Before the first admitted bash, write or edit, await one shared snapshot.
Resolve the validated bird home from the isolated child package path
`<home>/launch[-hex]/package` at the entry boundary. The child has a private
`HOME` and temp directory. Create a unique `<home>/guards/<run>/` outside
that disposable launch, with private directories (0700), exclusive files
(0600) and no symlink traversal. This applies with `--no-session` too.
Keep checkpoints and spills available after exit until manual cleanup.

- Enumerate tracked and nonignored untracked paths under cwd with bounded
  `git ls-files -z --cached --others --exclude-standard -- .` and no optional
  locks. In a confirmed plain directory use a bounded walk. A Git error cannot
  silently select the fallback. Exclude protected and dependency trees
  (`node_modules`), links, special files and nested repositories. Record
  omission categories. Plain folders have no Git ignore guarantee.
- Save current regular file bytes, relative paths, modes and content digests,
  including dirty work. Record already deleted tracked paths as absent.
  Bound capture and rescans to 10,000 files and 100 MiB each.
  Reject unsafe paths, races, incomplete reads or overflow. Block mutations
  when capture fails. Never advertise a partial checkpoint as usable.
- Compare paths, modes and contents against the preceding observation at
  `turn_end` after tool batches. Before the first possible mutation, read-only
  turns count as unchanged. A verified addition, deletion or change clears
  repetition history and the unchanged counter. Timestamps, successful calls,
  failed edits and identical rewrites alone earn no credit. Unknown comparisons
  count as unchanged and remain explicit. Keep comparing captured paths if
  ignore rules change. Compare separately against the original checkpoint
  for hand-back.
- This records working files only. Excluded, external, index, ref and remote
  changes are outside recovery. Document private data retention, comparison,
  selective manual restore and cleanup in the runtime docs. Never stash,
  commit, stage, reset, restore or delete user work automatically.

## Repetition and observations

Hash the tool name and stable validated arguments before timeout injection.
Sort object keys and preserve array order. Count attempts in admission order,
including same-batch and blocked attempts. In the last 12 including the new
call, block occurrence three and later of an identical call. This also catches
the next call after two cycles of length two through four. Return a concise
failure reason. The third repetition block since measured progress stops the
run, even in a mixed batch. Safety denials alone are separate from loop blocks.

Reset the stream scan per assistant message. At each 300-character advance on
`message_update` and again on finalized assistant `message_end`, inspect the
last 6,000 whitespace-normalized text and thinking characters. Stop on three
consecutive copies of a suffix whose shortest period is at least 64 characters.
Exclude tool arguments and short structural repetition. A final-only match
returns an empty same-role aborted replacement before persistence and tools.
Leave M3 errors and cancellations intact. Never quote reasoning in a diagnostic.

Record existing-target writes in shadow mode and edits without a prior
successful stock file read of that canonical path in this run as log-only
events. Directory listings, failures and shell reads give no read credit.
Use `pi.appendEntry` with event kind and counters only, in memory for
`--no-session`. Neither observation nor logging failure may change execution,
tool results, prompt, approvals or budgets.

## Shell and directory results

Set `tool_call.input.timeout` in seconds immediately before admitting bash.
Default to 120, cap at 600 and remaining wall time, preserve smaller positive
values and refuse invalid values. Use pi's shell cancellation and process-group
handling. Retain the native UTF-8 tail of at most 2,000 lines or 50 KiB plus
status and pointer. Keep stock file paging and the vendor's sorted 200-entry
directory listing with omitted count. Missing or inaccessible paths stay errors.

At `tool_result`, retain the full raw spill under the private run directory
before launch cleanup. Validate pi's `details.fullOutputPath` against the
private temp directory, expected filename, regular file and identity. For
thrown timeouts or aborts, require the exact terminal footer and matching
same-call `tool_execution_update` spill metadata. Never open a path supplied
solely by command text. Stream or link without loading the file into memory.
Update the generated pointer, details and any structured path consistently,
preserving error status, exit information and pi's structured output bounds.
On failure label the loss and omit invalid pointers. The preview limit bounds
model context. Full output can consume disk and may contain secrets.

## Budgets and hand-back

Check in table order before further work and after each batch. On a tie,
report the first exhausted limit. Never reject the last permitted answer
solely because the turn count reached 100.

| Limit              | Rule                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 60 minutes         | One monotonic deadline including approvals and retries. Arm a timer to interrupt a stalled stream or command and recheck elapsed time at admissions. |
| 100 turns          | Count `turn_start` events across retries and continuations. Allow turn 100 to finish naturally. Stop before a 101st request.                         |
| 20 unchanged turns | Count consecutive tool-bearing turns without a verified workspace change. Stop after the 20th before another request.                                |

At settlement report a guard stop once through sanitized core stderr and
available UI. Keep stdout protocol-clean. Mark print and JSON failures with
exit code 1. Keep TUI and RPC usable for a fresh prompt. Include reason,
elapsed time, turns, unchanged count, guard counts, checkpoint location and
added/changed/deleted counts or an explicit absent or unknown baseline,
last observed shell failure
(exit code or timeout and retained output reference if available), and a
manual inspection or recovery step. Omit raw commands, credentials, contents,
reasoning and model claims. Label checks unverified. M5 owns certification.

## Verification

Use red/green policy tests with a controlled clock and temporary workspaces.
Extend M3's `src/runtime/__tests__/cliFixture` minimally for scripted streams
through the real pinned CLI. Fake hooks alone miss batch and settlement
behavior. A benchmark campaign is outside M4.

| Criterion      | Required evidence                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Loops       | Threshold edges, cycles, mixed batches, unchanged and changed edits, short rows, thinking and final-chunk repeats. Check request counts and absence of a later marker write.                               |
| 2. Safety      | Protected aliases, compound and benign commands, headless denial, RPC accept, decline and expiry. Compare dirty, untracked and plain-folder snapshots, overflow and unchanged Git state.                   |
| 3. Bounds      | Default, shorter and clamped timeouts, actual process termination, byte and line edges, multibyte tail, nonzero exit, forged and failed spills, post-exit byte equality, directory and missing-file reads. |
| 4. Hand-back   | Each limit and ties, stalled stream, queued work, cancellation, replacement, M3 precedence, clean stdout, one-shot exit, fresh RPC prompt, accurate delta and sanitized unknowns.                          |
| 5. Observation | Successful rewrite and unread edit with metadata, prior read suppressing the latter, logging failure and unchanged model-visible inputs.                                                                   |

Compare first-request prompt and declared tools to the existing contract.
Record added context from failure messages and spill pointers. Run focused
tests and `pnpm check` serially. Follow with one supervised live read and edit
using the prescribed local Ollama model, disposable cwd and `MAGPIE_HOME`.
Verify canary, edited bytes, runtime status and exit. Record revision, versions,
outcomes and limitations. Keep destructive and exhaustion cases controlled.
