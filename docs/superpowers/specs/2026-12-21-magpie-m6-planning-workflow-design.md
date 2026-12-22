# Magpie M6 planning workflow

[Roadmap M6](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m6-planning-workflow)
• Decision D33 • Base `4da56d1ab00fdf8f9af1020c177cc1780f8ea526`

A person can inspect what Magpie learned from the working files, settle up
to three questions, then approve a spec and its implementation plan together.
Planning has read-only access to the workspace from launch through exit.
Approval saves a receipt and stops. It never unlocks tools in that session.

## Decisions

The coordinator confirmed all four recommendations under D33. The rationale
column records the reasons supplied with approval. The concrete interface,
limits and storage layout below are design choices within that decision.

| ID  | Question and options                                                                                          | Recommendation and reason                                                     | Approved        | Rejected               | Followed | Rationale and impact                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------- | ---------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| D33 | Adopt A1 through A4 together or revise individual choices?                                                    | Adopt all four for one reviewable path.                                       | All A           | Revise the package     | Yes      | Preserve ordinary launches, protect working files and require deliberate approval of a current draft. |
| A1  | A. Opt-in CLI over one guarded RPC session. B. TUI commands and a headless adapter.                           | A keeps terminal and script behavior together and controls all session input. | A               | B, two adapters        | Yes      | Flags and real terminal prompts leave ordinary launches unchanged.                                    |
| A2  | A. Standard and full. B. Also offer quick without clarification.                                              | A gives full an observable approach comparison and keeps direct build in M7.  | A, full default | B, add quick           | Yes      | Explicit depth boundaries.                                                                            |
| A3  | A. Read historical M5 evidence and treat check declarations as data. B. Run fresh checks in a sandboxed copy. | A avoids shell side effects and a new isolation dependency.                   | A               | B, sandboxed execution | Yes      | Protect the workspace and require a fresh tree comparison.                                            |
| A4  | A. Private resumable draft and digest-bound receipt. B. In-memory review with a separate export for scripts.  | A lets a script approve exactly what a person reviewed.                       | A               | B, separate export     | Yes      | Dismissal and approval must be distinct. Keep the draft private and stop before build.                |

## Entry and depth

Reserve a leading `--magpie-plan` in `birds/magpie/src/main.ts`. Keep the
ordinary [isolated launch](../../architecture.md#isolated-launch-primitives-opt-in)
through `runBird` unchanged. Use a strict, Magpie-only `node:util` parser for
planning and one help builder. Keep help and version paths free of model
requests. Reject unknown, repeated, conflicting or malformed options before
work. Never fall back from a planning error to ordinary coding. Accept one
literal goal after a real `--` as an alternative to `--goal`. Never forward
planning arguments to pi.

```sh
magpie --magpie-plan
magpie --magpie-plan --goal 'Reject impossible dates' --depth full
magpie --magpie-plan --goal 'Reject impossible dates' --depth standard \
  --magpie-checks='[{"id":"dates","command":"pnpm test dates"}]' \
  --baseline-run "$evidence_id"
magpie --magpie-plan --resume "$id" --answers '{"Q1":"B","Q2":"dismiss"}'
magpie --magpie-plan --resume "$id" --assume-defaults
magpie --magpie-plan --resume "$id" --status
magpie --magpie-plan --resume "$id" --approve "$draft_sha256"
magpie --magpie-plan --resume "$id" --decline
```

| Depth            | After cited exploration                                                                     | Shared boundary                                                 |
| ---------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `standard`       | Ask zero to three material clarifications. Skip the approach comparison.                    | Generate and review one spec and plan.                          |
| `full` (default) | First compare two or three approaches with trade-offs. Allow up to two more clarifications. | Use the chosen or assumed approach in the same combined review. |

Only prompt when stdin and stderr are both terminals. Use core
`askIfMissing` for the goal and `selectOption` for missing depth, questions
and approval. Put full first. Without a terminal, omitted depth means full
and a missing goal fails with a usable `--goal` example. Honor supplied
values without prompting. Offer `--non-interactive` to force pipe behavior on
a terminal. Use `Output` for progress, warnings and remedies. Keep review
text and prompts on stderr. Escape controls, ANSI and bidi in displayed data.

The parent emits one JSON result on stdout per successful invocation with
version, run ID, state and the corresponding review data. A successful
stage or status exits 0. Distinguish `questions`, `pending`, `declined` and
`approved` explicitly. Only the last carries an approval receipt. Invalid
input, stale state, failed generation, failed persistence or interruption
exits nonzero. Report a safe remedy and any resumable ID. No pipe waits for
input. Status, decline and approval require no inference or running server.

## One read-only conversation

Keep the controller, validators and private storage in `birds/magpie`. The
parent owns the terminal. It starts the same Magpie launcher with fixed
internal arguments for pinned pi 1.8.0 RPC and `--no-session`, private pipes
and no shell. Use `process.execPath` and the known entry path. Reuse the
brand, extension order, isolated home, M3 preflight, `bindSession`, lease,
input accounting and guarded transport. Keep the prescribed local
`inkling-2-mini-128k`, stock system prompt with existing addendum, tool
names, schemas and result formats. No new model-visible tools or resources.

1. Pass a fresh correlation ID through an internal string extension flag
   on the fixed RPC launch. Pin planning mode for that child at startup
   in the lock extension. Bind M4 once after M3. Use the guard-only path
   without `readChecks`. Signal readiness with a dedicated RPC
   `ctx.ui.setStatus` key and matching ID only after the runtime is ready
   and read-only policy is active for the expected cwd and run.
   Require this signal before sending any goal. A missing or failed
   extension, wrong mode, timeout or replacement ends the conversation.
2. Send a fixed user-message prefix, goal as data, depth, available check
   IDs, bounded eligible path listing and the exploration response shape.
   Let the model choose which files to read. Show the validated context
   note to the person before asking questions.
3. After answers, send a second user message carrying the resolved choices,
   assumptions and joint spec and plan shape. Keep the same conversation
   while connected. On resume start a fresh guarded session with the saved
   validated context and decisions. Never reopen a coding transcript.
4. For each prompt require acceptance, a final assistant text response with
   `stopReason: "stop"`, and a healthy, unaborted `agent_settled` after M3
   and M4 handlers. Require a matching guard status for that prompt's
   clean settlement. Accept these statuses only as RPC extension events.
   Ignore streamed claims, reasoning, intermediate tool turns and earlier
   answers. Fail on a handled or queued prompt, guard stop, runtime refusal,
   malformed protocol, lost child or incomplete output. Bound RPC frames,
   wait times and cleanup. Abort on interruption. Close pipes and reap the
   child on every exit, including a pause for scripted answers, and before
   publishing the draft.

Use only the RPC operations needed for prompts and cancellation. Never pass
through user RPC, direct bash, slash commands, resource overrides, session
redirects, reload or switching. Preserve M4's per-prompt 60-minute, 100-turn
and 20-unchanged-tool-turn budgets, including blocked calls and retries.
Keep the two model stages serial. A bad response ends the stage with a
diagnostic. No unbounded repair loop or automatic retry of a planning stage.

### Workspace boundary

Resolve the canonical launch cwd and `resolveBirdHome` before creating any
directory. Reject overlapping roots, including symlink and case aliases,
a home in the repository or Git administration directories, and unsafe
existing ancestors. Use only Magpie's own home, including for temporary
state. Reuse the [M4 scanner](../../magpie-runtime.md#m4-working-file-checkpoints-and-progress)
for Git and plain folders. Share its read-only scope construction with the
parent so a status or approval check needs no live private launch. Keep
child launch-layout validation intact. Use bounded, read-only Git probes
with optional locks, external filesystem monitors and lazy fetching disabled.
Never run project scripts or load ambient instructions.

In `evaluateToolCall`, after runtime, budgets and repetition, **deny by
default** in planning. Admit only stock `read` of an eligible regular file.
Check each call in a batch. Require an exact safe relative path, matching
M4 `pi-read` resolution, containment and current file identity. Reject
ambiguous aliases, escapes, links, protected files, directories, special
files and excluded paths before execution. Recheck after waits. Block
`bash` even for a proposed search, `edit`, `write` and unknown tools before
consent, checkpointing or execution. A failed policy check returns an
explicit block. Keep this active through both stages and all continuations.

Use a bounded, deterministic path listing with a visible omission count.
Allow at most 16 KiB of names. Record successful text reads by call ID,
path and visible line range. Require a nonempty context note of findings
with structured relative path, one-based line and short exact excerpt.
Verify each against text actually returned and the current file. Generate
display citations from these fields. Reject fabricated, truncated-away,
unread or stale citations. If nothing can be grounded, stop with a remedy.
A citation establishes the source location. The person judges the inference.

## Questions and artifacts

Validate each final text as one strict versioned JSON object using existing
Zod. Reject trailing prose, extra fields, invalid Unicode, blank required
values, oversized collections and duplicate IDs. Bound each model response
to 64 KiB UTF-8, each prose field to 2 KiB and each option label to 120
characters. Use ordered IDs such as `Q1`, `C1` and `T1`, with option IDs
`A`, `B` and optionally `C` scoped to their question. Treat filenames,
repository text and answers as untrusted data. Never let model output set
state, approval, the evidence verdict or executable declarations.

| Record            | Required content and validation                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exploration       | One to 16 cited findings plus ordered questions within the chosen depth. Full starts with one approach question.                                                                                |
| Question          | Stable ID, kind, prompt, two or three distinct labeled options with consequences, one valid recommended option ID, reason and what would change the recommendation.                             |
| Resolution        | Question ID, option ID and source. Preserve the options and recommendation. Distinguish explicit answers from dismissed or explicitly defaulted assumptions.                                    |
| Spec              | Goal, one to 32 unique criteria with IDs and observable statements, and one or more explicit exclusions. Bind the selected approach and resolutions from the controller.                        |
| Plan              | One to 32 ordered tasks with unique IDs, concrete action, nonempty list of safe workspace-relative file targets and nonempty verification links. Allow new files underneath safe ancestors.     |
| Verification link | One known criterion ID and either a declared check ID or manual steps with an expected observation. Reject unknown IDs and duplicate links. Every criterion needs at least one task and method. |

For example, task `T1` changes `src/date.ts` and `test/date.test.ts`.
Its link `{ "criterionId": "C1", "checkId": "dates" }` associates the
criterion “February 30 returns an invalid-date result” with the caller's
dates check. Another task can serve C1 with a manual test. Derive the
coverage table from these links and reject uncovered criteria. A copied
command string cannot stand in for a check ID. Manual methods stay unverified.

Show the recommendation first and explain its trade-off. A separate Dismiss
choice records the recommended value, why it was assumed and what might
change it. Core maps Escape, q and Ctrl-C to the same cancellation result.
Leave the run pending on cancellation. Never convert it to a choice.
Persist accepted answers before advancing. Scripts supply a map keyed by
pending question IDs or explicitly assume the remaining defaults. Reject
duplicate keys, unknown or already resolved questions, invalid options and
mixed answer modes before applying any changes. Return outstanding questions
and the next valid command when answers are incomplete. No questions means
proceed directly to drafting. If generation fails after all answers are
saved, `--resume` retries only drafting after revalidation.

## Baseline and current tree

`--magpie-checks` in the planning grammar uses M5's `parseChecks` unchanged.
Pin the ordered declarations and digest as data in the parent. Send only
safe IDs to the model. Never forward this flag to the child. M5's normal
`runChecks` calls a bash executor outside `tool_call`. Running even a
caller-supplied test here could write caches or change files.

- With no `--baseline-run`, show “No baseline supplied. Checks unverified.”
  Planning may continue with declared or manual verification methods.
- An explicit source requires matching declarations and a bounded M5 run ID
  under the same home's `guards/run-<id>`. Never search for the latest run
  or accept an arbitrary path. Reuse M5's no-follow private reads, manifest,
  spill and ledger validators. Check run identity, cwd and inode, scope,
  declaration bytes and digest, the final End record and every ordered
  baseline row. Require a complete stable attempt zero with known equal
  before and after digests, ordinary exits and intact output references.
  An unverified End alone cannot establish this. Reject partial, changed
  or mismatched evidence. Pin the selected ledger and manifest identities
  and hashes for later checks.
- Compare a fresh scan to the **baseline** digest using the source run ID,
  declaration digest and manifest paths with M5's tree serialization.
  Refuse an incomparable or changed source, even when its completion passed
  on a later tree. Display historical check IDs, exits, time, tree and run
  reference, including pre-existing failures. Never claim completion.
  [M5 freshness](../../magpie-runtime.md#m5-evidence-gate-caller-contract-and-private-ledger)
  requires the original process-local published writer. Never reconstruct
  that authority or compare digests made with different run IDs.

Independently pin the planning tree before exploration. Reuse the read-only
`rescanWorkspace` and M5 sorted row encoding over relative path, presence,
mode, size and content hash. Bind the planning ID, canonical cwd and device
and inode, Git or plain scope, Git root identities and declaration digest
(use the digest of an empty list for omission). Retain initial paths across
ignore changes. Share the pure digest operation without changing M5 bytes or
creating a checkpoint, ledger or progress observation for planning.

Rescan after exploration, before publishing the draft, on resume and after
the approval choice immediately before recording it. Recheck any selected
historical evidence too. Invalidate on drift, scan error, unsafe substitution
or overflow. Restart with a new ID. Keep M4's 10,000-file and 100 MiB bounds
and report omissions. This observes eligible working files. It cannot detect
every transient change and revert, freeze external writers or certify ignored
files, dependencies, Git refs or index state.

## Private state and the single gate

Store bounded versioned records under `<MAGPIE_HOME>/plans/<id>/` using
the resolved Magpie home, random 32-hex IDs, owned 0700 directories and
0600 regular single-link files. Reuse M4/M5 private-file checks. Validate
parents and opened identities, reject traversal and substitutions, and
publish complete synced writes atomically. Serialize competing updates to
one run and reject stale writers. Retain sensitive records until manual
cleanup. Keep raw RPC streams, reasoning and check output out of them.

Save the validated context, workspace binding, declarations, optional
evidence reference and resolutions at phase boundaries. Resume only by
explicit ID in the same home and cwd. Once drafted, freeze these inputs,
assumptions, spec and plan together in one immutable document. Compute
SHA-256 over its exact stored UTF-8 bytes. Read back and validate before
display. Show assumptions first, followed by facts, answers, baseline,
criteria, exclusions, tasks, file targets, exact declared checks, coverage,
scope limits and digest. Use the same data in terminal and JSON reviews.

| Current state         | Permitted transition                                                                                        |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| Questions outstanding | Answer or dismiss. Save progress and draft only after all are resolved.                                     |
| Draft pending         | Leave pending by default, explicitly decline, or deliberately approve the displayed spec and plan together. |
| Approved or declined  | Status only. Start a new run for revisions. Never overwrite or reuse a decision.                            |

The terminal starts on “Leave pending”. Require a distinct selection of
“Approve this spec and plan”. Off-terminal stop pending unless a subsequent
invocation names the run and exact full draft digest. Reject approval during
creation, while answering, through a generic pi approval switch or with a
missing or mismatched digest. Never infer it from defaults, silence, a model
claim or a successful check.

Reopen the draft after the choice, validate its identity and bytes against
the digest displayed or supplied, and recheck the workspace. On success,
publish one exclusive decision record containing version,
run ID, decision, draft digest, workspace identity and tree digest, timestamp
and terminal or flag source. Require a complete matching record and intact
draft for approved status. A failed write, race, cancellation or stale tree
cannot authorize work. Preserve a prior receipt as history if the workspace
later drifts. M7 must revalidate the exact approval and current tree and run
its own checks. M6 creates no build session, automated review, fix, rollback,
pull request, scout, model role or model-management policy.

## Verification required for M6

Use red/green tests with disposable projects and homes. Extend Magpie's
existing controlled loopback CLI fixture for the real pinned launcher.
Run focused tests, the existing M2 parity checks and `pnpm check` serially
with `SKIP_SKILLS_INSTALL=1`. Update runtime and architecture documentation
during implementation with flags, depth, retention, limitations and results.

| Roadmap criterion       | Required evidence                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read-only exploration   | Exercise real reads, invalid citations, mixed write, edit, bash and unknown calls, aliases, unsafe homes, Git monitor sentinels, extension failure and cancellation. Compare dirty, untracked, ignored and protected bytes, modes, directory entries, index and refs before and after. Watch for transient writes and assert zero mutation or project-check executions. |
| Choices and assumptions | Unit-test bounds, missing recommendations, invalid maps, dismissals, defaults and cancellation. Exercise a real interactive PTY with stdin and stderr attached, capture stdout separately, navigate menus and verify terminal restoration and saved provenance.                                                                                                         |
| Coverage                | Reject missing exclusions, duplicate IDs, bad paths, uncovered criteria, orphan tasks, unknown checks and empty manual methods. Validate many-to-many links and the rendered table.                                                                                                                                                                                     |
| Approval                | In separate real PTY runs approve, refuse, cancel and change a file while the gate waits. Exercise the equivalent flag paths, stale digest, forged model approval, crossed cwd, simultaneous decisions, interrupted publication and restart. Inspect receipts independently and count zero build starts.                                                                |
| Depth                   | Prove full defaults to an approach comparison, standard skips it, and both carry the decisions into the same gate. Compare interactive and piped drafts for equivalent inputs.                                                                                                                                                                                          |
| M5 readiness            | In a separate controlled M5 run produce real stable baseline rows and ledger evidence. Exercise green and pre-existing red, no evidence, missing rows, altered spills, changed declarations, same-size edits, mode drift and a later green completion on a different tree.                                                                                              |

Compare ordinary and planning system prompt and declared tools on the wire.
Record added user-message bytes, input tokens, turns, reads and elapsed time.
Keep shared core, legacy, locked manifests and M2 wire goldens untouched.
Run a supervised disposable live canary using the prescribed local model,
verify a real citation, decision, draft and unchanged workspace independently,
and record the revision and any admission or model-output gap. Preserve M3
admission and D27 pre-warm limits. Never download or evict models.
