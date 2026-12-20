# Magpie M3 single-model runtime

- **Design date** 2026-12-20
- **Starting revision** `4f0e95bfba63e6637903b13f67ffb5d4399b7002`
- **Scope** [Roadmap M3](../../roadmaps/2026-12-11-magpie-offline-harness-roadmap.md#m3-single-model-runtime), decision D20

Magpie begins work only after the prescribed local model is ready. It keeps
that model resident while the session is open and stops before acting on a
response whose input may have been truncated. A running server, an installed
tag and an active context window are three separate facts.

## Ownership and model contract

Keep this behavior in `birds/magpie`. The [isolated launcher](../../architecture.md)
already supplies the two callbacks Magpie needs. The [M2 baseline](../../magpie-baseline.md)
seals the shared core runtime tree. Leave core, the pinned engine, both
evaluation arms, their manifests and wire goldens untouched.

| Owner                                        | Responsibility                                                                                                                                                                                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `birds/magpie/src/model`                     | One immutable prescription drives CLI lock, private registry, runtime checks and display.                                                                                                                                                            |
| `birds/magpie/src/runtime`                   | A small Ollama adapter inspects the installation and residents, preloads or renews only the prescribed model, and returns validated observations or a failure with a remedy. Policy consumes these observations, a clock and a local memory reading. |
| `birds/magpie/src/main.ts`                   | Supply `checkModel` for parent preflight and `writeModels` for the exclusive private registry. Return normal readiness failures through core before spawning pi.                                                                                     |
| `birds/magpie/extensions/magpieModelLock.ts` | Bind the same policy to the child session, model restoration, request accounting, tool blocking and footer. Keep the existing extension order and confined switch check.                                                                             |

Use `ollama/inkling-2-mini-128k`, `openai-completions`, text input,
`contextWindow=131072`, `max_tokens=32768` and the server's high thinking
default. The prescribed SHA-256 digest is
`fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0`.
Ship it in Magpie without importing evaluation code or reading its data.
Accept the exact bare name or `:latest` only, and 64 hex digits with an
optional `sha256:` prefix. Reject conflicting identities, duplicates and
remote models. A new digest requires a deliberate prescription change.

Preserve the [M2 wire contract](../../magpie-baseline.md) for normal requests,
including omitted reasoning fields, stock prompt, Magpie addendum, tools,
guards and VCC. Retain explicit one-run inputs, sterile discovery, private
homes, session confinement and refusal of model flags. No new settings,
selectors, providers, downloads, unload commands, model roles, scheduling,
workflow controls or changes to compaction. Keep Node 22.19+ source execution
with erasable TypeScript and relative `.ts` imports.

## Preflight before spawn

Use one fixed origin, `http://127.0.0.1:11434`, including the provider's
`/v1` base. Contact it directly without proxies, redirects or fallback.
Bound metadata requests to 3 seconds each and preload to 60 seconds,
including response reads. Reject non-success status, invalid JSON, server
errors, ambiguous or missing required fields and invalid numeric values.
No prompt or tool call is a readiness probe. Help, version, engine help and
argument rejections that precede readiness remain network-free.

1. **Health and identity.** Require a valid `GET /api/tags` and one installed
   match with the prescribed digest and positive byte size. Ignore unrelated
   installed tags. Query `POST /api/show` for the fixed name. Require
   `inkling2_loop` architecture, `nvfp4` quantization, `mlx` runner,
   completion, tools and thinking capabilities, and default thinking `high`.
   Parse exactly one `num_ctx 131072` line from `parameters` with flexible
   whitespace. The observed architecture ceiling of 1048576 is irrelevant to
   active capacity. On Ollama 0.40.21 the tag's family and quantization can
   be empty. Use the show response for those fields.
2. **Inspect before loading.** Read `GET /api/ps`. Validate an already loaded
   target in place. Refuse a conflicting or incorrectly configured resident.
   If the target is absent, require an empty resident list to avoid causing
   Ollama to evict another tool's model. Also require local available memory
   from `process.availableMemory()` of at least
   `max(24 GiB, installed bytes) + 8 GiB`. Fail on an unknown reading.
   This admission threshold rounds up the [observed cold footprint](../../research/magpie/03-model-and-runtime.md)
   and leaves room for project work. It cannot guarantee space for a long
   conversation. Recheck immediately before cold load. If the resident
   list changed, stop and retry from a fresh inspection.
3. **Acquire a finite lease.** When needed, send an empty
   `POST /api/generate` with only the prescribed model, `stream: false`
   and `keep_alive: "10m"`. Require a completed load response for that
   identity. Never override context on preload. Skip this request when the
   target already has at least ten minutes remaining or an indefinite lease.
4. **Prove readiness.** Read `/api/ps` again. Require one matching digest
   and name, `context_length === 131072`, full GPU residency
   (`size_vram === size`, both positive byte counts) and a future
   `expires_at` covering the next two-minute refresh. After a ten-minute
   lease request require at least nine minutes remaining to catch ignored
   keep-alives. Check any reported runner against MLX. Use loaded size for
   status. A successful preload alone proves none of these facts.

The design-time inspection found an empty resident list. Capture the real
warm response on the prescribed host during implementation and verify these
field meanings, expiry behavior and memory margin before accepting the
adapter. Resolve discrepancies against live evidence. Never silently drop a
required check or infer active state from installation metadata.

## Session lifetime and failure handling

The parent makes no ongoing requests. The child starts blocked, restores the
locked model on `session_start`, checks the provider, ID, local endpoint,
API and limits, and independently validates residency. Reassert on
`model_select`. Keep the existing input and agent guards. Recheck identity
and residency immediately before each provider request, including subsequent
tool turns. A stale session, lost resident or changed tag stops generation.
Only a fresh launch can cold load. The local provider must reject redirects
on chat as well as control requests. Test with a second listening endpoint
and prove that it receives no request.

While idle, inspect every two minutes. Renew with the empty request when
less than ten minutes remain, then verify residency and expiry again. Skip
renewal for longer or indefinite leases. Before accepting a completed
response, check and renew as needed because chat can reset expiry. Never
request an indefinite lease. If chat shortened another client's longer
lease, report the change. Serialize checks and renewals, wait for an
in-flight renewal before generation and never send a heartbeat during
generation. On shutdown, reload, fork or replacement, cancel timers and
outstanding work, clear status and discard stale callbacks by session
identity. Keep no durable lease state. Leases acquired by Magpie expire
naturally after a crash.

Never send a release, stop, delete or zero-duration request, even for a
pre-existing copy of the target. Never target a foreign resident. If another
model is present alongside a healthy target, inspect without forcing a
reload. Fail if safe renewal cannot be established. Ollama controls eviction
and other clients can race a check. Revalidate after every lease operation
and report drift without trying to repair the server.

## Detect unreliable input before tools run

Use the pinned pi 1.8.0 provider and message hooks. A `turn_end` check alone
would run after tool execution.

1. At `before_provider_request`, inspect the actual chat payload after
   context preparation. Estimate input as the ceiling of the Unicode
   code point count of compact JSON for `{messages, tools}` divided by four.
   Include system text, tool schemas, calls and results. Keep only counts
   for the current request. Leave the payload unchanged.
2. Track the final raw `usage.prompt_tokens` from `provider_stream_event`.
   Reset response accounting on retries. At assistant `message_end`,
   reconstruct the server input as `usage.input + cacheRead + cacheWrite`.
   Require nonnegative safe integers and a positive total matching the raw
   count. Pi subtracts cache hits and writes from input. Add each back once
   and exclude generated tokens. Never compare cumulative session totals or
   reuse a previous turn's count.
3. For a completed response, let the shortfall be estimate minus reported
   input. At or above `max(2048, ceil(0.30 × estimate))`, stop with
   **possible input truncation**. For an estimate of 10000, a report of
   7000 stops and 7001 passes. The absolute floor absorbs small prompt
   overhead. The relative margin allows for tokenization differences.
   A larger reported count alone is no truncation signal.
4. Missing, contradictory or malformed accounting on a successful response
   means **input unverified**. Preserve transport failures and cancellations
   as distinct outcomes. Clear pending counts on completion, abort, retry
   replacement and session teardown. Recompute after compaction.

On a runtime or integrity failure, latch the session blocked, abort the run
and prevent retries, queued prompts and tool execution. For an unreliable
assistant response, return a same-role error replacement at `message_end`
with no executable calls or successful answer. Also block `tool_call` while
latched. Verify the pinned bundle actually stops before sending a failed
request or executing any tool. Throwing from a hook alone is insufficient.
Already streamed text may be visible. Mark that response unreliable and
require a fresh launch after correction. Keep this failure latched for the
child process across reloads and switches. A successful model restoration
cannot clear it.

## What the person sees

Use a Magpie `ctx.ui.setStatus` footer entry showing health, model, last
verified input over active context and loaded memory in GiB. Show unknown
input before the first response. Refresh after checks and turns. Replace
stale success immediately on failure. Use core `Output` for preload progress
and actionable stderr diagnostics. Keep stdout valid for text, JSON and RPC.
Failed startup and failed one-shot work exit nonzero, including JSON print.
Interactive and RPC sessions remain blocked after failure.

| Failure                              | Diagnostic and recovery                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unreachable or incompatible server   | Name endpoint and failed check. Suggest `ollama serve` for an unavailable server or `ollama --version` and `ollama show inkling-2-mini-128k` for incompatible metadata.                                                                         |
| Missing or wrong model               | Give expected and observed identity. For a missing tag explain how to use `FROM inkling-2-mini` and `PARAMETER num_ctx 131072` with `ollama create inkling-2-mini-128k -f Modelfile` from the approved local base. Verify the resulting digest. |
| Capacity, residency or lease failure | Give observed and required bytes, context or expiry as applicable. Suggest `ollama ps`, waiting for other work to finish or freeing memory, then relaunching.                                                                                   |
| Unverified or suspect input          | Give available counts, window and threshold. Check the local server's usage reporting or context and retry with a shorter fresh session. Never log prompt contents.                                                                             |

## Verification required for M3

| Roadmap criterion     | Controlled proof                                                                                                                                                                                                     | Live proof on the prescribed host                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Startup            | Inject HTTP and memory readings. Cover cold and warm paths, threshold boundaries, exact digest and tag, show fields, active context and full GPU residency.                                                          | Record version, tag, configured and active context, GPU bytes, memory before cold load and lease expiry. Repeat warm.                                                                     |
| 2. Stop on failure    | Exercise timeout, redirect, malformed data, wrong build, inadequate memory, model drift and failed restore. Prove no spawn or blocked inference, actionable stderr and correct exit status.                          | Confirm real CLI lock refusal and network-free help without disrupting Ollama.                                                                                                            |
| 3. Input integrity    | Exercise both threshold boundaries, missing usage, cache splits, retries, aborts, compaction and multi-turn tools. A suspect response requesting a file write must leave the file absent and make no follow-up call. | Compare estimates, raw and reconstructed counts on short prose, long code, repeated prefixes, cached turns and tool results. Record margins and require no false stops on intact samples. |
| 4. Pinning and status | Advance a fake clock through idle, long generation, renewal failure, reload, switch and shutdown. Verify one timer, no stale updates, clean structured output and nonzero print failures.                            | Observe footer and expiry across more than five idle minutes, then a successful tool turn without reload. Verify renewal ceases on exit.                                                  |
| 5. Non-interference   | Record all request destinations and bodies with foreign-only, mixed and longer-lived residents. Assert zero foreign mutations, cold loads beside foreign models or unloads.                                          | Compare resident inventories before and after. Wait for safe cold conditions without evicting anything.                                                                                   |

Calibrate the heuristic against real usage before shipping. Include a
controlled shortfall well above the threshold and reconcile cached counts
against the wire. If live reports omit cache breakdowns, record that limit
and prove nonzero splits with fixtures. Report any required live check that
could not run as pending.

Run red/green tests against the actual pinned CLI as well as isolated policy
tests. D20 allows extending only the test fakes needed by evolving Magpie,
including `scripts/magpie-eval/launchProbe/fakeOllama.ts`. Supply realistic
metadata, lease responses and usage. Preserve every existing assertion,
hostile discovery probe, legacy and bare wire golden and sealed manifest.
No production bypass or baseline regeneration. Update the architecture and
runtime documentation with implementation evidence. Require a green
`SKIP_SKILLS_INSTALL=1 pnpm check` on Node 24.19.0, including the scripts
suite, alongside the live checks.
