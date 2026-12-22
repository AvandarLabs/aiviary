# Magpie Verification Gate and Private Run Ledger

<small>

> <table border="0">
> <tr><th colspan="2">Files</th><th colspan="2">Lines</th></tr>
> <tr><td>Changed (total)</td><td>129</td><td>Insertions (+)</td><td>26,571</td></tr>
> <tr><td>Added</td><td>92</td><td>Deletions (-)</td><td>960</td></tr>
> <tr><td>Deleted</td><td>0</td><td>Net change</td><td>+25,611</td></tr>
> </table>

</small>

## 1. Purpose

Even with model pinning, safety confirmations, private working-file checkpoints<sup>G2</sup>, and turn and wall-time limits in place, Magpie had no way to verify whether the code left in the workspace passed local checks before finishing a run. A model could claim tests passed without running them, run a check before editing a file and never re-run it, or stop at the output token limit while the engine still marked the run completed, leaving operators with unverified code and no durable record of what ran.

This change:

- Lets callers pass local check commands with `--magpie-checks`, bound to the launch directory and rejecting empty or no-op commands (§4).
- Fingerprints eligible working-tree files before and after checks, including files later ignored by `.gitignore`, to prove checked files match disk (§5).
- Stores per-run check results and SHA-256 hashes of truncated command logs in private tamper-checked run files (§6).
- Runs declared checks serially through Magpie's safety confirmations and timeout limits without counting them as model turns (§7).
- Re-runs checks when the model finishes and sends up to two 4 KiB failure summaries back for repair within existing run limits (§8).
- Runs baseline checks before chat, re-verifies final files and evidence against late cancellations when a run finishes, and prints one verdict<sup>G17</sup> (§9).

## 2. Background technical context

```text
packages/
└── core/
birds/magpie/
├── extensions/
│   └── magpieModelLock.ts   (changed)
└── src/
    ├── main.ts
    ├── runtime/
    │   ├── bindSession/
    │   └── session/
    └── guards/
        ├── bindGuards/      (changed)
        ├── checkpoint/      (changed)
        ├── evidence/        (new)
        ├── safety/
        └── shell/           (changed)
```

<small>

| Unit                 | What it is                                                                                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`               | Shared `@avandar/aiviary-core` package used by every bird CLI. Its `runBird` launcher starts pi in an isolated view for Magpie, and `Output` writes status messages to stderr.                                                                                                                      |
| `magpieModelLock.ts` | Pi extension loaded inside each `magpie` child process. It calls `bindSession` to lock the local model, registers `--magpie-checks`, and passes a reader for `--magpie-checks` into `bindGuards`.                                                                                                   |
| `main.ts`            | Terminal entry point for `magpie`. It forwards arguments through `core`'s `runBird` launcher to pi with `magpieModelLock.ts` attached, without parsing extension flags itself.                                                                                                                      |
| `bindSession`        | Locks Magpie to its local Ollama model, blocks session switches outside Magpie's session directory, and latches runtime failures. Called before `bindGuards`, it also owns error reporting for refusals and output-length stops in one-shot modes<sup>G7</sup> (`print` and `json`).                |
| `session`            | Holds the per-process `SessionOwner` key and `ChildSession` handle returned by `bindSession`. `magpieModelLock.ts` stores launch-time `--magpie-checks` state under `SessionOwner`, and `bindGuards` queries `ChildSession` for runtime blocks, failures, or aborts.                                |
| `bindGuards`         | Enforces per-prompt wall-time, turn-count, and unchanged-turn limits across pi lifecycle hooks. This change extends it to run baseline and pre-settlement<sup>G9</sup> checks, observe late aborts, verify workspace and ledger<sup>G6</sup> files, and report one verdict<sup>G17</sup> to stderr. |
| `checkpoint`         | Copies working-tree files into private `<birdHome>/guards/run-<id>/` storage before edits and tracks turn progress via `observe()`. This change adds a read-only workspace fingerprint<sup>G16</sup> scanner and shared private-directory validators for `evidence`.                                |
| `evidence`           | New verification subsystem invoked by `bindGuards` when `--magpie-checks` is passed. It validates declarations, writes check results and spill<sup>G15</sup> digests to `ledger.jsonl`, runs checks serially through pi's bash tool, and builds bounded repair messages.                            |
| `safety`             | Enforces workspace boundaries, protected paths, and destructive-command consent via `authorize()`, and parses commands via `tokenizeShell()`. `evidence` calls `tokenizeShell()` to reject no-op commands and `authorize()` to require consent and recheck targets before each check.               |
| `shell`              | Inspects pi bash results, clamps command timeouts to remaining wall time, and copies truncated temp logs into `spills/` via `retainSpill()` and `createShell()`. This change adds streaming SHA-256 digests to `retainSpill()` and opt-in per-call spill<sup>G15</sup> lookup to `createShell()`.   |

</small>

## 3. Shape of the solution

All production code in this change lives inside `birds/magpie`, leaving `@avandar/aiviary-core`, the frozen baseline bird `birds/magpie-legacy`, and the sealed evaluation goldens untouched, alongside documentation updates in `docs/`. The single child extension entry point (`birds/magpie/extensions/magpieModelLock.ts`) continues to call `bindSession()` first, then registers the `--magpie-checks` string flag, stores the parsed declaration and canonical launch directory on the process's `SessionOwner`, and passes `readChecks` into `bindGuards()`.

Six dependent strands compose inside `bindGuards` to turn a prompt run into a verified or explicitly unverified result. Caller check declarations and launch-directory binding (§4) validate the JSON command list once per child process and refuse execution if the working directory changes. Read-only workspace fingerprints (§5) extend the existing checkpoint<sup>G2</sup> scanner so Magpie can hash eligible working files before and after every check without mutating turn-progress state. The private append-only ledger<sup>G6</sup> and spill<sup>G15</sup> integrity layer (§6) records every run, check result, retained spill digest, and terminal verdict<sup>G17</sup> under `<birdHome>/guards/run-<id>/ledger.jsonl` and exposes `readEvidence()` and `isFresh()` for downstream callers. Serial check execution (§7) runs each command directly via pi's bash tool while explicitly reusing safety authorization, target revalidation, timeout clamping, and an isolated shell spill tracker. The pre-settlement<sup>G9</sup> gate and repair feedback<sup>G11</sup> builder (§8) re-run the full suite at `agent_before_settle`, defer when user work queues, cap repair turns<sup>G12</sup> at two, and allocate up to 4 KiB of escaped failure context fairly across failing checks. Run-owned lifecycle binding, settlement<sup>G14</sup> certification, and abort observation (§9) coordinate baseline checks before the first chat request, keep the ledger writable across repair turns and follow-ups, observe late `AgentSession.prototype.abort()` calls, and certify completion only after post-write tree and artifact checks pass synchronously at `agent_settled`.

```mermaid
%%{init: {'themeVariables': {'fontSize': '20px'}, 'flowchart': {'wrappingWidth': 540, 'nodeSpacing': 25, 'rankSpacing': 32}}}%%
flowchart TD
  A["1. Flag registration and launch pin<br/>magpieModelLock.ts registers --magpie-checks<br/>and pins Selection + launchCwd to SessionOwner"]
  B["2. Declaration parser<br/>declarationsHelpers.ts + placeholderHelpers.ts<br/>validate 1..8 checks and compute declarationDigest"]
  C["3. Read-only workspace fingerprint<br/>checkpoint/treeIdentity hashes sorted file rows<br/>and retains seen paths across ignore edits"]
  D["4. Private ledger and spill integrity<br/>ledgerHelpers.ts + retainSpill persist 0600 JSONL<br/>with inode, size, and SHA-256 checks"]
  E["5. Serial guarded check runner<br/>runChecks.ts calls authorize, tree.scan, revalidate,<br/>createBashTool.execute, and isolated createShell"]
  F["6. Pre-settlement gate and 4 KiB repairs<br/>completionHelpers.ts + makeFeedbackFromFailures.ts<br/>cap repairs at 2 within existing run budgets"]
  G["7. Run lifecycle and settlement acceptance<br/>bindGuards + evidenceSettleHelpers + abort observer<br/>verify pre/post-End tree and artifacts<br/>and emit one verdict"]
  A -->|"parses flag once"| B
  A -->|"passes readChecks"| G
  G -->|"runs baseline at agent_start<br/>and completion at agent_before_settle"| E
  G -->|"evaluates<br/>completion boundary"| F
  F -->|"invokes completion pass"| E
  E -->|"scans tree<br/>before/after check"| C
  E -->|"appends result rows<br/>and spills"| D
  G -->|"opens ledger and runs<br/>pre/post-End verification"| D
  G -->|"runs final tree scan<br/>at agent_settled"| C
```

> _Every check pass runs through the same serial executor and appends to one private run ledger<sup>G6</sup>, while Magpie certifies completion only after its `agent_settled` handler re-verifies the workspace tree, checkpoint<sup>G2</sup> manifest, ledger, and retained output logs._
>
> **Diagram key**
>
> |                               |                                                                                                                                   |
> | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
> | **`SessionOwner`**            | Process-wide key isolating one Magpie child process's runtime and launch-check state across reloads.                              |
> | **`Selection` / `launchCwd`** | Parsed `--magpie-checks` result (`omitted`, `invalid`, or 1 to 8 `declared` checks) and canonical launch directory.               |
> | **`declarationDigest`**       | SHA-256 hash of the ordered `[id, command]` list, binding tree scans and ledger<sup>G6</sup> validation to one exact suite.       |
> | **`agent_before_settle`**     | pi lifecycle hook fired when the model finishes a turn sequence, before the run closes, where Magpie can append a repair message. |
> | **`agent_settled`**           | pi lifecycle hook fired after the run closes, where Magpie runs final file checks and writes the terminal `end` record.           |
> | **pre/post-End**              | Verification checks run before and after appending the ledger's<sup>G6</sup> single terminal `end` row.                           |

## 4. Callers declare local checks with `--magpie-checks`, validated once and bound to the launch directory

This strand is the CLI entry boundary for local checks: it defines how a caller passes commands via `--magpie-checks`, how Magpie separates omitted flags from invalid declarations, how the parsed check list and launch working directory stay fixed across in-process session reloads (`/reload`, `/new`, `/resume`, `/fork`), and how trivial no-op placeholder commands<sup>G8</sup> are rejected before any model request runs.

### 4.1 `--magpie-checks` is parsed once per child process and kept on the launch directory across session reloads

Because pi `1.8.0` reloads extensions on `/reload`, `/new`, `/resume`, and `/fork`, reading `process.cwd()` or `pi.getFlag("magpie-checks")` fresh on every extension load would let a resumed session switch into a different directory and execute checks intended for the launch workspace. `birds/magpie/extensions/magpieModelLock.ts` avoids that by storing a `LaunchChecksPin` in a process-global `WeakMap` keyed by the single `SessionOwner` returned by `getProcessSessionOwner()`.

**File: `birds/magpie/extensions/magpieModelLock.ts`**

```typescript {7-11,16-18}
export default function magpieModelLock(pi: ExtensionAPI): void {
  const owner = getProcessSessionOwner();
  const { session } = bindSession({
    ...
  });
  try {
    pi.registerFlag(_MAGPIE_CHECKS_FLAG, {
      type: "string",
      description: "JSON array of local checks",
    });
    const launchPin = _ensureLaunchChecksPin(owner);
    bindGuards({
      pi,
      session,
      packageDir: _readPackageDir(),
      readChecks: () => {
        return _readPinnedChecks({ pi, pin: launchPin });
      },
      reportError: Output.error,
      reportSuccess: Output.success,
      reportWarning: Output.warning,
      onOneShotFailure: _markOneShotExit,
    });
  } catch (error: unknown) {
    ...
```

When `magpieModelLock` first loads, `_ensureLaunchChecksPin(owner)` captures `process.cwd()` once. Later, when `session_start` invokes `readChecks()`, `_readPinnedChecks()` memoizes the promise returned by `_loadLaunchChecks()`, which parses `pi.getFlag("magpie-checks")` with `parseChecks()` and resolves `realpath(resolve(rawLaunchCwd))`. Subsequent session replacements inside the same child process reuse that memoized `ReadChecksResult` instead of rebasing onto a resumed session's directory. If `bindGuards()` throws during registration, the `catch` block disposes the newly bound session and calls `retainProcessAdmissionGate()` so the child process continues blocking provider chat requests and foreign session opens until exit.

Because `--magpie-checks` is registered as an ordinary pi extension string flag with no default value and no custom argv parser in `main.ts`, pi `1.8.0`'s standard flag rules apply unchanged: a repeated `--magpie-checks` keeps the last value, tokens after `--` stay literal prompt text, and `--help`, `--pi-help`, `--version`, and locked `--model` / `--provider` / `--models` refusals run before extension startup with zero network calls.

### 4.2 Check declarations accept 1 to 8 unique commands and hash their ordered list into a declaration digest

`parseChecks(raw)` in `birds/magpie/src/guards/evidence/declarations/declarationsHelpers.ts` turns the raw flag value into one of three frozen `Selection` variants:

| Raw input                                                                                                                                                           | Resulting `Selection`                             | Effect on run                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `undefined` (flag omitted)                                                                                                                                          | `{ kind: "omitted" }`                             | Ordinary unchecked run; warns explicitly at settlement<sup>G14</sup> without failing exit status                                                                 |
| `"[]"`, blank, non-string, > 256 KiB, malformed JSON, extra keys, > 8 entries, invalid ID, control chars, duplicate ID/command, or placeholder command<sup>G8</sup> | `{ kind: "invalid", reason, fix }`                | Aborts run before first chat request; reports sanitized error with safe fix example and exits `1` in one-shot modes<sup>G7</sup>                                 |
| Valid JSON array of 1 to 8 `{ id, command }` objects                                                                                                                | `{ kind: "declared", checks, declarationDigest }` | Enforces baseline pass<sup>G1</sup> before chat, completion pass<sup>G3</sup> at pre-settlement<sup>G9</sup>, and final verification at settlement<sup>G14</sup> |

Validation checks the entire list before returning any entry:

- **IDs:** well-formed UTF-16 matching `^[A-Za-z0-9_-]{1,48}$`, distinct across the array.
- **Commands:** well-formed UTF-16, non-blank after trim, at most `2,048` UTF-8 bytes each, distinct by exact string equality, and free of C0/C1 control characters (`< 0x20`, `0x7f..0x9f`) or Unicode line/paragraph separators (`U+2028`, `U+2029`). Exact command bytes (including leading or internal spaces) and declaration order are preserved verbatim.
- **No untrusted echo:** `_createInvalidSelection(reason)` returns a fixed diagnostic string plus `MAGPIE_CHECKS_FIX_EXAMPLE` (`--magpie-checks='[{"id":"unit","command":"pnpm test"}]'`) without echoing caller-supplied bytes back into stderr.
- **Declaration digest<sup>G4</sup>:** `makeDeclarationDigestFromChecks(checks)` hashes `JSON.stringify(checks.map((c) => [c.id, c.command]))` as UTF-8 with SHA-256. Reordering two checks or changing a single byte in any command changes the declaration digest, which binds both workspace tree digests<sup>G16</sup> and ledger<sup>G6</sup> validation to the exact ordered suite.

### 4.3 Placeholder detection rejects standalone no-op commands like `true`, `echo`, and `exit 0`

A caller or wrapper passing `true`, `:`, `exit 0`, or standalone `echo ok` would receive a `Verified` stderr verdict<sup>G17</sup> while testing nothing. `isPlaceholderCommand(command)` in `birds/magpie/src/guards/evidence/declarations/placeholderHelpers.ts` filters trivial no-ops while leaving compound assertions and real commands intact.

**File: `birds/magpie/src/guards/evidence/declarations/placeholderHelpers.ts`**

```typescript {15-33}
export function isPlaceholderCommand(command: string): boolean {
  const trimmed = command.trim();
  const tokenized = tokenizeShell(trimmed);
  if (!tokenized.ok) {
    ...
  }
  const unwrapped = _unwrapSimpleGrouping(tokenized.tokens);
  if (unwrapped.length === 0) {
    return true;
  }
  const standaloneWords = _extractStandaloneWords(unwrapped);
  if (standaloneWords === undefined) {
    return false;
  }
  const { assignments, commandWords } =
    _splitLeadingAssignments(standaloneWords);
  if (commandWords.length === 0) {
    return !assignments.some((word) => {
      return word.hasExpansion || word.embeddedCommands.length > 0;
    });
  }
  const unwrappedCommand = _stripBareCommandWrappers(commandWords);
  const firstWord = unwrappedCommand[0];
  if (firstWord === undefined) {
    return true;
  }
  if (firstWord.hasExpansion) {
    return false;
  }
  if (_ALWAYS_PLACEHOLDER_COMMANDS.has(firstWord.value)) {
    return true;
  }
  return firstWord.value === "exit" && _isZeroExitPlaceholder(unwrappedCommand);
}
```

The detector runs five ordered steps over tokens produced by `tokenizeShell()` in `birds/magpie/src/guards/safety/`:

1. **Fallback on un-tokenizable input:** If `tokenizeShell()` fails (for example, on an unbalanced quote), a conservative fallback rejects only inputs that contain none of `&&`, `||`, `|`, or `;` and match `^(?:(?::|true|echo|printf)(?:\s|$)|exit(?:\s+[+-]?0+)?$)`.
2. **Unwrap simple grouping:** `_unwrapSimpleGrouping()` strips trailing `;` operators and recursively peels balanced outer `( ... )` and `{ ... }` groups. An empty result (such as `()`) is rejected as a placeholder command<sup>G8</sup>.
3. **Require a standalone simple command:** `_extractStandaloneWords()` collects words while skipping redirect targets (such as `> /dev/null`). Any non-redirect shell operator (`&&`, `||`, `|`, `;`, `&`) causes it to return `undefined`, so compound commands like `test -f out.txt && echo ok` are kept as non-placeholders.
4. **Split all leading `NAME=VALUE` assignments:** `_splitLeadingAssignments()` separates every leading assignment word (`word.isAssignment === true`) from the remaining command vector, even when an assignment value contains parameter expansion. If no command words remain, literal-only assignments (like `CHECK_MODE=unit`) are rejected as placeholders, while assignments containing expansion or command substitution (like `OUT=$(make check)` or `${VAR:?err}`) are preserved because evaluating them executes real work.
5. **Unwrap `command`/`builtin` and inspect the head word:** `_stripBareCommandWrappers()` strips leading unexpanded `command` or `builtin` prefixes (including `--`). If the resulting first word is unexpanded and matches `:`, `true`, `/bin/true`, `/usr/bin/true`, `echo`, `/bin/echo`, `/usr/bin/echo`, `printf`, `/bin/printf`, `/usr/bin/printf`, or `exit` with no argument or a single zero-valued numeric argument (`^[+-]?0+$`), the command is rejected.

**Worked examples:**

| Input command                | Intermediate classification                                                                                   | Outcome            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------ |
| `CHECK_MODE=$MODE true`      | `assignments=[CHECK_MODE=$MODE]`, `commandWords=[true]`, `firstWord="true"` in `_ALWAYS_PLACEHOLDER_COMMANDS` | Rejected (`true`)  |
| `CHECK_MODE=unit`            | `assignments=[CHECK_MODE=unit]` (no expansion), `commandWords=[]`                                             | Rejected (`true`)  |
| `OUT=$(make check)`          | `assignments=[OUT=$(make check)]` (`embeddedCommands.length > 0`), `commandWords=[]`                          | Accepted (`false`) |
| `(command -- exit 00;)`      | Unwrapped to `[command, --, exit, 00]`, wrapper stripped to `[exit, 00]`, matches `_ZERO_EXIT_PATTERN`        | Rejected (`true`)  |
| `NODE_ENV=test pnpm test`    | `assignments=[NODE_ENV=test]`, `commandWords=[pnpm, test]`, `firstWord="pnpm"`                                | Accepted (`false`) |
| `test -s out.txt && echo ok` | `_extractStandaloneWords` sees `&&` operator and returns `undefined`                                          | Accepted (`false`) |

Placeholder rejection is deliberately a coarse guardrail against obvious no-ops, not a proof of test quality: callers still own check relevance and script trust.

## 5. Read-only workspace fingerprints track working files across `.gitignore` changes without altering turn progress

To prove that declared checks passed against the exact working files still on disk when a run finishes, Magpie computes a deterministic workspace fingerprint<sup>G16</sup> without modifying the existing unchanged-turn progress counter. This strand explains how `Checkpoint.tree` builds that tree digest and how a retained path<sup>G13</sup> list keeps tracking previously seen files even if `.gitignore` rules later exclude them.

### 5.1 Read-only workspace scans reuse the checkpoint scanner without advancing turn-progress tracking

The existing `Checkpoint` already scans eligible working files under canonical `cwd` using `rescanWorkspace()`, but `checkpoint.observe()` advances `previousSnapshot` so `bindGuards` can detect whether the model made progress since the last tool turn. Calling `observe()` during check passes or settlement<sup>G14</sup> would corrupt the unchanged-turn counter, while relying on Git `HEAD` or the index would miss dirty working files, untracked files, and plain non-Git directories.

This change therefore exposes a frozen `tree: TreeIdentity` property directly on `Checkpoint` inside `birds/magpie/src/guards/checkpoint/capture.ts`. `createTreeIdentity()` in `birds/magpie/src/guards/checkpoint/treeIdentity/createTreeIdentity.ts` reuses `rescanWorkspace()` in read-only mode without touching `previousSnapshot`, the serialized `observe()` queue, `delta()`, or any Git refs or index entries. When Magpie creates a run's initial pre-edit checkpoint<sup>G2</sup>, `publishManifestAtomically()` in `birds/magpie/src/guards/checkpoint/storageHelpers/manifestStorageHelpers.ts` writes `manifest.json` (the checkpoint's inventory of captured files, Git or plain `sourceMode`, and per-category `omissions` counts for excluded entries such as protected paths, `node_modules`, symlinks, hard links, special files, and nested repos) at mode `0600` via an exclusive temp file, `link`, and `unlink`, returning its `{ identity: { dev, ino }, sha256 }`. `createTreeIdentity()` freezes `runId` (parsed from `run-<16..64hex>`), `runDirectoryIdentity`, `manifestIdentity`, `manifestSha256`, `sourceMode`, and `omissions` so the ledger<sup>G6</sup> layer can verify that on-disk files still match their capture-time inodes and hashes.

### 5.2 Previously seen working-tree paths stay tracked after `.gitignore` rules exclude them

If a model creates a file `generated/probe.txt` on turn 1, edits it, and then adds `generated/` to `.gitignore` on turn 2, a plain `git ls-files` rescan would stop enumerating `generated/probe.txt`, making a subsequent mutation invisible to check tree digests<sup>G16</sup>. To close that gap without changing how `observe()` handles scan failures, `capture()` creates a `RetainedPathTracker` (`birds/magpie/src/guards/checkpoint/treeIdentity/createRetainedPathTracker.ts`) seeded from the checkpoint's<sup>G2</sup> initial `baselinePaths` and updated on every `observe()` and `tree.scan()` snapshot that has no `incomparablePaths` (such as a retained path<sup>G13</sup> replaced by a symlink or multi-link hard link).

**File: `birds/magpie/src/guards/checkpoint/treeIdentity/createRetainedPathTracker.ts`**

```typescript {8-10,12,15-19}
function _recordRetainedSnapshot(
  options: Readonly<{
    state: RetainedPathState;
    snapshot: Readonly<WorkspaceSnapshot>;
  }>,
): void {
  const { state, snapshot } = options;
  if (state.overflowed || snapshot.incomparablePaths.size > 0) {
    return;
  }
  snapshot.presentFiles.forEach((_record, relativePath) => {
    _recordOneRetainedPath({ state, relativePath, preferLatestSpelling: true });
  });
  snapshot.absentPaths.forEach((relativePath) => {
    _recordOneRetainedPath({
      state,
      relativePath,
      preferLatestSpelling: false,
    });
  });
}
```

The tracker stores keys normalized with `makePathComparisonKeyFromRelativePath()` so case-insensitive macOS volumes treat `Foo.ts` and `foo.ts` as one retained path<sup>G13</sup> while updating the stored spelling to the latest present path. Its size is capped at `MAX_CHECKPOINT_FILES` (`10,000`). If adding a new distinct path exceeds `10,000`, `state.overflowed` latches silently inside `recordSnapshot()` rather than throwing: `observe()` continues unaffected, whereas the next `tree.scan()` checks `retainedTracker.hasOverflowed()` before and after scanning and throws so verification fails closed.

### 5.3 Each workspace scan verifies directory and Git-root stability before hashing sorted file rows

Each call to `tree.scan(declarationDigest)` performs five checks around `rescanWorkspace()`:

1. **Validate declaration digest<sup>G4</sup> and retention cap:** Rejects anything other than a 64-character lowercase hex `declarationDigest` or an already-overflowed `retainedTracker`.
2. **Pre-scan scope check (`_assertCapturedScopeIntact`):** Calls `assertWorkspaceCwdIntact(workspace)` to verify canonical `cwd` identity `(dev, ino)`, then re-runs `discoverGitRoots(workspace.cwd)`. In `"git"` mode, `topLevel`, `gitDir`, `gitCommonDir`, and the `lstat` `(dev, ino)` identities of every captured Git admin directory must match capture; in `"plain"` mode, `freshGit.status` must still be `"none"` (rejecting a workspace that initialized `.git` mid-run).
3. **Fresh streaming rescan:** Calls `rescanWorkspace({ workspace, retainedPaths: retainedTracker.snapshotPaths() })`, which hashes file bytes fresh even when `size` and `mtime` match.
4. **Post-scan scope check and row validation:** Re-runs `_assertCapturedScopeIntact()` to catch directory or Git-root swaps during the walk, then rejects any `incomparablePaths` (such as a retained path<sup>G13</sup> turned into a symlink or multi-link hard link), any byte total above `MAX_CHECKPOINT_BYTES` (`100 MiB`), any conflicting present/absent path, or any row count above `10,000`.
5. **Deterministic UTF-16 sort and hash:** Sorts rows with a locale-independent UTF-16 code-unit comparator (`left < right ? -1 : left > right ? 1 : 0`) and computes SHA-256 over UTF-8 JSON of the version-1 tuple `[version, runId, cwd, cwdDev, cwdIno, sourceMode, declarationDigest, rows]`:

```json
[
  1,
  "3e0e13ba166fc97263646765d4db4563",
  "/tmp/example-project",
  "16777234",
  "98412011",
  "git",
  "a1b2...64hex",
  [
    ["deleted-tracked.txt", "absent"],
    ["src/index.ts", "present", "0644", 142, "9f86...64hex"]
  ]
]
```

**Worked trace:** Suppose `src/tmp.ts` is created on turn 1 (recorded by `observe()` into `retainedTracker`) and added to `.gitignore` on turn 2. During the completion pass<sup>G3</sup>, `tree.scan(declarationDigest)` passes `retainedTracker.snapshotPaths()` to `rescanWorkspace()`, which still probes `src/tmp.ts` explicitly even though Git now ignores it. Editing `src/tmp.ts` changes its `sha256` in the hashed row; deleting it changes its row to `["src/tmp.ts", "absent"]`; replacing it with a symlink places it in `incomparablePaths` and rejects `tree.scan()`.

**Coverage boundary:** `tree.scan()` inherits the checkpoint<sup>G2</sup> scanner's exclusions (never-seen ignored untracked files, protected paths such as `.env` and `.git`, `node_modules`, symlinks, hard links, special files, nested repositories, Git index, and refs) and holds no filesystem lock against an external process modifying and reverting a file between two scans.

## 6. Check results and truncated command logs are recorded in a tamper-checked private ledger per run

In-memory workspace fingerprints disappear if Magpie crashes, runs without saving a pi session transcript (`--no-session`), or passes verification records to a downstream caller. This strand explains how Magpie stores check results in a private append-only evidence ledger<sup>G6</sup> (`ledger.jsonl`), records SHA-256 hashes for copied truncated command logs (spills<sup>G15</sup>), and exposes `readEvidence()` and `isFresh()` so callers can tell whether a verified ledger still matches the files on disk.

### 6.1 Each run writes one append-only `ledger.jsonl` alongside its checkpoint manifest and retained output logs

Every run with declared checks writes `ledger.jsonl` directly inside its private checkpoint<sup>G2</sup> directory, outside the disposable launch tree:

```text
<birdHome>/guards/                    (0700, owned by current OS user, outside the disposable launch directory)
└── run-<16..64hex>/                  (0700, pinned runDirectoryIdentity)
    ├── manifest.json                 (0600, pinned manifestIdentity + manifestSha256)
    ├── ledger.jsonl                  (0600, exclusive O_CREAT|O_EXCL|O_APPEND|O_NOFOLLOW)
    ├── files/                        (0700, pre-edit checkpoint blobs)
    └── spills/                       (0700, verified 0600 bash-<hex>.log output copies)
```

Shared validators in `birds/magpie/src/guards/checkpoint/storageHelpers/privateDirectoryHelpers.ts` (`assertValidatedPrivateRunDirectory`, `assertPrivateRealDirectory`, `assertPrivateRegularFileStats`) verify that `birdHome` is a real canonical directory owned by the current OS user matching its captured `(dev, ino)` identity, that `guards` and `run-<id>` are real `0700` canonical directories owned by the current OS user (with `guards` outside the launch root and matching its expected identity when supplied, and `run-<id>` matching its captured `runDirectoryIdentity`), and that every regular file (`manifest.json`, `ledger.jsonl`, and each retained spill<sup>G15</sup>) is owned, single-link (`nlink === 1`), exact mode `0600`, and free of symlinks.

```mermaid
%%{init: {'themeVariables': {'fontSize': '20px'}, 'er': {'layoutDirection': 'TB', 'entityPadding': 10}}}%%
erDiagram
  CHECKPOINT_MANIFEST ||--|| RUN_RECORD : "pins manifestIdentity + manifestSha256"
  RUN_RECORD ||--o{ RESULT_RECORD : "binds runId, checks, declarationDigest"
  RUN_RECORD ||--|| END_RECORD : "terminates ledger once"
  RESULT_RECORD |o--o| RETAINED_SPILL : "optional spill ref (path, inode, bytes, sha256)"

  RUN_RECORD {
    int version "1"
    string type "run"
    string runId "16..64 hex"
    string cwd "canonical launch cwd"
    string sourceMode "git | plain"
    string declarationDigest "64-hex SHA-256"
    string manifestSha256 "64-hex SHA-256"
    string startedAt "ISO-8601 run creation time"
  }
  RESULT_RECORD {
    int version "1"
    string type "result"
    string phase "baseline | completion"
    int attempt "0 for baseline, 1..N for completion"
    string id "declared check ID"
    string beforeDigest "64-hex or unknown"
    string afterDigest "64-hex or unknown"
    int exitCode "optional ordinary exit >= 0"
    string failureKind "optional non-ordinary failure"
    string tail "escaped UTF-8 <= 4096 bytes"
    boolean truncated
  }
  END_RECORD {
    int version "1"
    string type "end"
    string verdict "verified | failed | unverified"
    string reason "sanitized bounded summary"
    int finalAttempt "0..N matching last pass"
    int repairs "0..2"
    string finalDigest "64-hex or unknown"
    string endedAt "ISO-8601 end time"
  }
  RETAINED_SPILL {
    string path "spills/bash-<hex>.log"
    string dev_ino "decimal FileIdentity"
    int byteLength "exact bytes"
    string sha256 "64-hex streamed SHA-256"
  }
```

> _One `run` row opens the ledger<sup>G6</sup>, ordered `result` rows record baseline and completion passes<sup>G3</sup> with optional retained spill<sup>G15</sup> digests, and a single `end` row terminates the file._
>
> **Diagram key**
>
> |                           |                                                                                                   |
> | ------------------------- | ------------------------------------------------------------------------------------------------- |
> | **`CHECKPOINT_MANIFEST`** | Private `0600` `manifest.json` file pinning captured workspace files and exclusions for this run. |
> | **`cwd`**                 | Canonical launch working directory pinned when `magpie` started.                                  |
> | **`FileIdentity`**        | Decimal device and inode pair (`dev`, `ino`) verifying that a file on disk was not replaced.      |

`birds/magpie/src/guards/evidence/recordsHelpers/recordsHelpers.ts` enforces strict encoding and decoding on every line: Zod strict objects (`version: 1`), no unescaped `\n` or `\r`, mandatory trailing LF (`0x0a`), fatal UTF-8 decoding (`ignoreBOM: true`), and a `128 KiB` per-line cap (`MAX_LEDGER_LINE_BYTES`). `validateLedgerRecordSequence()` in `birds/magpie/src/guards/evidence/recordValidationHelpers.ts` enforces that:

- The file begins with a `run` row matching the expected `runId`, `cwd`, `cwdIdentity`, `sourceMode`, `omissions`, `manifestIdentity`, `manifestSha256`, ordered `checks`, `declarationDigest`, and `startedAt`, and terminates with exactly one `end` row.
- Attempts are strictly consecutive (`baseline` attempt `0`, then `completion` attempts `1..N`), and every pass's check IDs are an exact prefix of declared order.
- Every pass before the final pass is complete and stable: all declared checks are present with an ordinary `exitCode`, no `failureKind`, a `spill.status` of `"none"` or `"retained"` (never `"lost"`), and a known 64-hex SHA-256 `beforeDigest` equal to `afterDigest` (never `"unknown"`).
- A `verified` `end` requires a complete stable final completion pass<sup>G3</sup> whose tree digest<sup>G16</sup> matches `end.finalDigest` and whose every check exited `0`; a `failed` `end` requires the same completeness and digest match with at least one nonzero exit; an `unverified` `end` permits an incomplete or absent final pass.

### 6.2 Truncated check logs are SHA-256 hashed while copying and tracked only for check executions

Returning only the copied file path string from `retainSpill()` cannot detect whether a retained spill<sup>G15</sup> was deleted or overwritten in place with the same byte length, so the ledger's<sup>G6</sup> `result` row now records its `(dev, ino)`, `byteLength`, and `sha256`.

- `birds/magpie/src/guards/shell/retainSpill/spillStreamHelpers.ts` updates `streamSpillBytes()` to feed every copied chunk into a SHA-256 hasher while streaming from the validated pi temp spill<sup>G15</sup> into the exclusive `0600` destination under `spills/bash-<hex>.log`, returning `{ byteLength, sha256 }`. `retainSpill()` now returns a `RetainedSpill` object `{ path, identity: { dev, ino }, byteLength, sha256 }`.
- `birds/magpie/src/guards/shell/createShell.ts` extracts its spill<sup>G15</sup> routing helpers into `shellSpillHelpers.ts` and adds an opt-in option `{ trackRetainedSpills?: boolean }` plus `takeRetainedSpill(toolCallId)`. Ordinary model shells leave `trackRetainedSpills` off so unread per-call metadata never grows across 100-turn runs, whereas `runChecks()` constructs a dedicated per-pass `createShell(retainSpill, { trackRetainedSpills: true })` and consumes each check's `RetainedSpill` immediately.
- `verifyRetainedSpills()` and `verifyPublishedArtifacts()` in `birds/magpie/src/guards/evidence/ledgerIoHelpers/ledgerSpillHelpers.ts` open `manifest.json`, `ledger.jsonl`, and every referenced spill<sup>G15</sup> with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, stream 64 KiB chunks to recompute SHA-256, reject concurrent size growth or shrinkage, and verify handle and path stats (`(dev, ino)`, owner, `0600`, `nlink === 1`, exact byte count) both before and after reading.

### 6.3 A run's check ledger is accepted as up to date only after its owning run finishes post-write verification

`openLedger()` in `birds/magpie/src/guards/evidence/ledger/ledgerHelpers.ts` rejects opening a second ledger<sup>G6</sup> on the same `checkpoint.tree`, validates the private run directory and `manifest.json`, opens `ledger.jsonl` with `O_CREAT | O_EXCL | O_APPEND | O_NOFOLLOW | O_RDWR` at mode `0600`, registers a process-local tracker in `LEDGER_TRACKERS` (a `WeakMap<TreeIdentity, LedgerWrittenTracker>`), and appends and `fsync`s the `run` row before returning the `Ledger` handle.

Every `append()` and `finish()` runs through `_runExclusiveWrite()` in `ledgerWriterHelpers.ts`, which enforces exclusive non-overlapping writes (poisoning and closing the ledger<sup>G6</sup> if a concurrent write arrives), verifies the private directory chain and open handle identity/size before and after `writeAllHandleBytes()` + `handle.sync()`, updates a running SHA-256 hasher, and poisons and closes the handle on any error without deleting prior history.

Writing and validating the `end` row in `ledger.finish(end)` does **not** establish freshness<sup>G5</sup> on its own. Settlement<sup>G14</sup> must still run post-write workspace and artifact checks before certifying the run. The ledger<sup>G6</sup> therefore separates provisional finalization from synchronous publication<sup>G10</sup>:

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}}}%%
stateDiagram-v2
  [*] --> Open : openLedger() writes and fsyncs run row
  Open --> Open : ledger.invalidatePublication() latches ineligible<br/>(finish can still write unverified end)
  Open --> Poisoned : write error,<br/>concurrent write,<br/>or close() before finish
  Open --> FinishedProvisional : ledger.finish(end) appends end,<br/>closes handle, validates read-back
  FinishedProvisional --> Published : synchronous ledger.acceptPublication()<br/>on verified end (if not invalidated)
  FinishedProvisional --> Invalidated : ledger.invalidatePublication()<br/>on abort, drift,<br/>timeout, or tamper
  Published --> Invalidated : ledger.invalidatePublication()<br/>if ownership/guard stops before settle
  Poisoned --> [*]
  Invalidated --> [*]
```

> _`isFresh()` returns `true` only in the `Published` state; `FinishedProvisional` stays ineligible until the run's `agent_settled` handler completes its checks after writing the `end` row and calls `acceptPublication()` synchronously._
>
> **Diagram key**
>
> |                           |                                                                                                                |
> | ------------------------- | -------------------------------------------------------------------------------------------------------------- |
> | **`Open`**                | Ledger<sup>G6</sup> handle is open for appending `result` rows and one future `end` row.                       |
> | **`FinishedProvisional`** | Terminal `end` row is synced and validated on read-back, but post-write checks have not yet certified the run. |
> | **`Published`**           | Post-write workspace and artifact checks succeeded; `isFresh()` can now return `true`.                         |
> | **`Poisoned`**            | A write error, concurrent write, or premature close terminated writes without publishing.                      |
> | **`Invalidated`**         | Run-level abort, drift, timeout, or tampering permanently disabled `isFresh()` for this ledger<sup>G6</sup>.   |

**File: `birds/magpie/src/guards/evidence/ledger/ledgerHelpers.ts`**

```typescript {5-10,20-23,31-36}
export async function isFresh(
  expected: Readonly<EvidenceRef>,
): Promise<boolean> {
  try {
    const tracker = LEDGER_TRACKERS.get(expected.checkpoint.tree);
    if (
      !_isTrackerEligibleForFreshness({
        tracker,
        expectedIdentity: expected.ledgerIdentity,
      })
    ) {
      return false;
    }
    const evidence = await readEvidence(expected);
    if (
      evidence.end.verdict !== "verified" ||
      evidence.baseline.length !== expected.selection.checks.length ||
      evidence.completions.length === 0 ||
      !isKnownTreeDigest(evidence.end.finalDigest) ||
      !_isTrackerEligibleForFreshness({
        tracker,
        expectedIdentity: expected.ledgerIdentity,
      })
    ) {
      return false;
    }
    const currentDigest = await expected.checkpoint.tree.scan(
      expected.selection.declarationDigest,
    );
    return (
      _isTrackerEligibleForFreshness({
        tracker,
        expectedIdentity: expected.ledgerIdentity,
      }) &&
      isKnownTreeDigest(currentDigest) &&
      currentDigest === evidence.end.finalDigest
    );
  } catch {
    return false;
  }
}
```

Both `readEvidence(expected)` and `isFresh(expected)` accept an `EvidenceRef` pairing the run's `selection`, `workspace`, `checkpoint`, `startedAt` timestamp, and expected `ledgerIdentity` `(dev, ino)`. Keying `LEDGER_TRACKERS` in memory on the original `checkpoint.tree` object identity creates a deliberate split:

- **`readEvidence(expected)`** works on historical or detached `EvidenceRef` values (constructed outside the original live run or after process restart), as long as the on-disk directory chain, manifest, ledger<sup>G6</sup> records, and retained spills<sup>G15</sup> pass all identity, schema, and SHA-256 checks, while still enforcing exact written byte count and SHA-256 whenever a live tracker exists for `expected.checkpoint.tree`.
- **`isFresh(expected)`** refuses detached or reconstructed `checkpoint.tree` objects immediately without invoking their `scan()` method, requires the registered tracker to be unpoisoned, finished, published, and not invalidated before and after both `readEvidence()` and a fresh `checkpoint.tree.scan(declarationDigest)`, and returns `false` on any drift, declaration mismatch, or error.

## 7. Declared checks run serially through safety authorization without forging model turns

This strand executes one complete baseline pass<sup>G1</sup> or completion pass<sup>G3</sup> over the caller's declared checks.

### 7.1 `runChecks` executes declared commands directly through pi's bash tool instead of model tool hooks

A reader familiar with `bindGuards` might assume declared checks run through pi's `tool_call` hook pipeline like a model-issued bash call. **Checks deliberately bypass pi's tool-call hooks.** Instead, `runChecks()` in `birds/magpie/src/guards/evidence/runChecks/runChecks.ts` invokes pi's exported `createBashTool(workspace.cwd).execute(...)` directly so check runs consume wall time and get pi's process-group cancellation without creating fake model tool calls, inflating turn counts, crediting unchanged-turn checkpoint<sup>G2</sup> progress, or overwriting `run.shell.lastFailure()` (the shell guard's record of the model's last failed bash command, reported if a run-budget guard stops the run). Because normal tool hooks do not run, `runOneCheck()` explicitly invokes safety `authorize()`, fresh interactive consent, target revalidation, budget-clamped timeouts, and a dedicated per-pass `createShell(..., { trackRetainedSpills: true })` tracker.

```mermaid
%%{init: {'themeVariables': {'fontSize': '18px'}, 'flowchart': {'wrappingWidth': 520, 'nodeSpacing': 30, 'rankSpacing': 28}}}%%
flowchart TD
  S1["Step 1. checkLiveAndCwd<br/>verifies ownership, model-lock health, guard stop,<br/>signal, wall budget, and canonical ctx.cwd"]
  S2["Step 2. admitCheckOrRecordFailure<br/>calls safety authorize() with bash ToolCallEvent<br/>and requires fresh consent plus revalidate()"]
  S3["Step 3. scanBeforeCheck<br/>calls tree.scan() and pins or checks<br/>constant passDigest before execution"]
  S4["Step 4. revalidateAndComputeTimeout<br/>rechecks live cwd, awaits revalidate(),<br/>clamps timeout to min(120s, remainingMs)"]
  S5["Step 5. _executeAndFinalizeCheck<br/>runs createBashTool.execute with isolated<br/>createShell update bridge and combined signal"]
  S6["Step 6. _finalizeResolvedExecution / _finalizeThrownExecution<br/>validates exit_code/isError, scans tree after exit,<br/>retains spills, sanitizes 4 KiB tail, appends ledger"]
  S1 --> S2 --> S3 --> S4 --> S5 --> S6
  S6 -->|"stable ordinary exit:<br/>next declared check"| S1
  S6 -->|"drift, lost spill, denial, timeout, abort,<br/>invalid status, scan/storage error: stop pass"| FAIL["Return incomplete Pass<br/>(zero repair turns spent)"]
  S6 -->|"after final check:<br/>verifyRetainedSpillPaths<br/>+ final checkLiveAndCwd"| OK["Return complete Pass<br/>with constant passDigest"]
```

> _Every declared check in a pass executes serially through the same six gates; ordinary nonzero exits continue so the model sees every failure, while a safety denial, workspace file drift, missing output log, timeout, or abort stops the pass immediately._
>
> **Diagram key**
>
> |                                    |                                                                                                                                    |
> | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
> | **`passDigest`**                   | Workspace tree SHA-256 captured before the first check in a pass; every subsequent before/after scan in that pass must match it.   |
> | **`authorize()` / `revalidate()`** | Safety guard admission check (including interactive consent) and its pre-execution target re-verification callback.                |
> | **`createShell`**                  | Isolated per-pass shell spill<sup>G15</sup> tracker that captures truncated command logs without touching the model's shell state. |

#### Step 1. `checkLiveAndCwd`

Before starting each declared check, `runOneCheck()` in `birds/magpie/src/guards/evidence/runChecks/checkExecutionHelpers.ts` verifies session ownership, model-lock runtime health, no guard stop, no aborted signal, positive `remainingMs()`, and live canonical `ctx.cwd` (via the run-scoped `verifyCwd` callback or `realpath` fallback). A failure here sets `state.failure` and stops the loop without executing the check or forging a ledger<sup>G6</sup> row for an unstarted check. This check must run first so an already-expired, cancelled, or directory-drifted run never spawns a subprocess.

#### Step 2. `admitCheckOrRecordFailure`

`birds/magpie/src/guards/evidence/runChecks/checkAuthorizationHelpers.ts` constructs a synthetic local `ToolCallEvent` (`toolName: "bash"`, `input: { command }`) and passes it to safety `authorize()` with an `authContext` proxy whose `signal` combines the run/session signal and `ctx.signal`. Declaring a command on `--magpie-checks` never implies consent: if safety rules classify the command as risky or destructive, `authorize()` blocks in non-interactive one-shot modes<sup>G7</sup> (`print` and `json`) or prompts via `ctx.ui.confirm` in TUI and RPC modes. After `authorize()` returns, Magpie re-checks `checkLiveAndCwd()` and refuses fail-closed if `admission.block` is true or `admission.revalidate` (the safety guard's pre-execution target re-check callback) is missing, recording a `denied` (or abort/timeout) row in `ledger.jsonl` and stopping the pass. Without this step, `--magpie-checks` could bypass protected-path refusals and interactive consent.

#### Step 3. `scanBeforeCheck`

Immediately after authorization waits finish, `scanBeforeCheck()` runs `checkpoint.tree.scan(declarationDigest)`. On the first check in a pass, the returned tree digest<sup>G16</sup> initializes `state.passDigest`. On subsequent checks, any difference from `state.passDigest` records `failureKind: "scan-error"` in `ledger.jsonl` (the ledger<sup>G6</sup> record schema has no separate `"drift"` category) and stops the pass with pass `failureKind: "drift"`. Running this after `authorize()` ensures that files modified by the user while waiting on a confirmation dialog cannot silently span a pass.

#### Step 4. `revalidateAndComputeTimeout`

`revalidateAndComputeTimeout()` verifies live canonical `ctx.cwd`, captures `(capturedCtx, verifiedRawCwd)`, awaits `admission.revalidate()`, and then performs **only synchronous checks** (`checkPassLiveness`, unchanged `ctx` and raw `cwd`, `revalidation.ok`, and `makeTimeoutSecondsFromBudget({ remainingMs })`, which caps bash execution at 120 seconds or remaining wall time). Keeping post-revalidation validation synchronous avoids inserting another async filesystem wait between target revalidation and subprocess startup. If budget is exhausted or revalidation fails, it records a `timeout` or `denied` row and stops the pass.

#### Step 5. `_executeAndFinalizeCheck`

`_executeBashDirectly()` runs `createBashTool(workspace.cwd).execute(toolCallId, { command, timeout: timeoutSeconds }, effectiveSignal, onUpdate)`. While the command runs, `_createUpdateBridge()` forwards every `partialResult` into both `createCallUpdateTracker()` (recording truncation/spill<sup>G15</sup> flags and observed spill paths) and the isolated per-pass `checkShell.update()`. Because `checkShell` is private to this pass and only follows spill paths reported in pi's structured `details` metadata (`partialResult.details` updates and the resolved result's `details.fullOutputPath`, rejecting conflicts), check output never touches the model's `run.shell.lastFailure()` and file paths printed in stdout or present in command text are never opened as spills.

#### Step 6. `_finalizeResolvedExecution` and `_finalizeThrownExecution`

- **Resolved calls:** `validateResolvedBashResult()` in `birds/magpie/src/guards/evidence/checkResultHelpers/checkResultValidationHelpers.ts` requires a plain record with valid content blocks, a non-negative safe integer `structuredContent.exit_code` (rejecting `-0`), and consistent `isError` (`undefined`/`false` for exit `0`; `true` for exit `> 0`). Text output alone can never establish a pass; missing or contradictory metadata records `invalid-status` and stops the pass. Next, `_scanAfterExecution()` scans the workspace tree immediately after exit (even for nonzero exits). `_persistOrdinaryCheckResult()` then bridges the result through `checkShell.finish()`, verifies any required spill<sup>G15</sup> via `takeRetainedSpill()` and `verifyRetainedSpills()`, sanitizes the output tail, appends the `result` row to `ledger.jsonl`, and stops the pass if `spill.status === "lost"` or `afterDigest !== state.passDigest`.
- **Thrown calls:** `classifyThrownBashError()` uses `parseTerminalStatus()` and `effectiveSignal.aborted` solely to classify thrown errors as `timeout`, `aborted`, `invalid-status` (terminated without exit code), or `execution-error`, bridging same-call spill<sup>G15</sup> metadata and recording an incomplete row that stops the pass. It never converts a thrown exception into an ordinary exit.
- **Final pass check (`_finalizePassOutcome`):** After the last check finishes without `state.failure`, `runChecks()` re-verifies every retained spill<sup>G15</sup> across the pass via `verifyRetainedSpillPaths()` and re-runs `checkLiveAndCwd()`, returning `{ complete: true, digest: state.passDigest, results }` only when every declared check produced a verified row on the identical `passDigest`.

### 7.2 Why a missing truncated output log or a check that edits workspace files aborts the check pass

Two checks compose so a zero exit code never hides corrupted evidence or side effects. First, `validateResolvedBashResult()` marks `isSpillRequired` whenever `details`, `structuredContent`, or any `onUpdate` frame reported truncation or a spill<sup>G15</sup> path/error; if `checkShell.finish()` cannot retain the spill or `verifyRetainedSpills()` detects deletion, replacement, or content tampering on disk, `processResolvedCheckOutput()` records `spill: { status: "lost" }`, and `_applyPostAppendStopRules()` sets `state.failure = { failureKind: "spill-lost", ... }` even when `exitCode === 0`. Second, comparing `afterDigest` to `state.passDigest` immediately after every check (and re-checking `beforeDigest` before the next check) catches any check command that modifies eligible workspace files: a zero-exit mutating check still records its `beforeDigest` and `afterDigest` in the ledger<sup>G6</sup> and immediately aborts the pass with `failureKind: "drift"`.

### 7.3 Why output previews redact declared commands and temporary log paths before clipping to 4 KiB

`sanitizeCheckPreview()` and `makeCheckTailFromText()` in `birds/magpie/src/guards/evidence/checkOutputHelpers.ts` clean check output in a fixed order before clipping to `4,096` UTF-8 bytes:

1. Strip verified pi terminal status lines (`Command exited with code N`, timeout/abort notices) and verified pi `[Showing ...]` spill<sup>G15</sup> footers using the exact observed spill paths.
2. Normalize silent commands (`wasSilent && (body === "(no output)" || body === "")`) to `""`.
3. Redact every declared command (raw and trimmed), every known spill<sup>G15</sup> path (including macOS `/private` aliases), spill filenames under known directories, and generic `pi-bash-*.log` / `spills/bash-*.log` patterns with `[redacted]` **before** clipping so partial substrings cannot survive at the clip boundary.
4. Escape every Unicode code point (including controls, ANSI escapes, bidi/zero-width characters, and unpaired UTF-16 surrogates) and accumulate complete escaped units from the tail backward until the next unit would exceed `4,096` UTF-8 bytes, setting `truncated: true` if any prefix was dropped.

## 8. Failing checks before a run finishes trigger up to two repair turns with 4 KiB of failure output

Running checks when the model finishes is only half the gate: when checks return ordinary nonzero exit codes on a stable workspace (no file drift or execution errors during the pass), Magpie sends the model bounded repair feedback<sup>G11</sup> inside the same run without resetting the turn, unchanged-turn, or wall-time limits or interrupting queued user input.

### 8.1 Checks run before a prompt closes defer to queued user messages and share the run's turn and wall-time limits

`onBeforeSettle()` in `birds/magpie/src/guards/evidence/completion/completionHelpers.ts` runs at pi's pre-settlement<sup>G9</sup> hook (`agent_before_settle`) and tracks per-run state in `CompletionState` (`baselineComplete`, `lastAssistantStopReason`, `attempts`, `repairs`, provisional `candidate`, and `terminalFailure`).

| Condition checked at `agent_before_settle`                                                              | When unsatisfied                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run owned, active, unsettled, healthy, unstopped, not aborted, `remainingMs() > 0`                      | Returns `undefined` without running checks (triggers `run.stop("wall-time")` if budget hit `0`)                                                                                                               |
| `state.baselineComplete === true`                                                                       | Skips completion pass<sup>G3</sup>; run settles as unverified                                                                                                                                                 |
| `event.outcome === "completed"` AND `state.lastAssistantStopReason === "stop"`                          | Rejects `"length"`, `"error"`, `"aborted"`, or unknown stop reasons (pi marks output-length stops as `outcome === "completed"`, so checking `lastAssistantStopReason` prevents certifying a truncated answer) |
| `event.continue !== true`, no `event.context.pendingMessages`, and `ctx.hasPendingMessages() === false` | Defers to pi so queued user steering or follow-up work runs first                                                                                                                                             |

If eligible, `onBeforeSettle()` always runs the full declared check suite even when the baseline pass<sup>G1</sup> already exited `0` or the model edited zero files; neither a passing baseline nor an unchanged workspace can skip completion verification. `onBeforeSettle()` increments `state.attempts` and runs `run.trackInFlight(check(attempt))` (registering the promise on the run so settlement<sup>G14</sup> and shutdown await it before closing the ledger<sup>G6</sup>). When the pass returns, `_canCommitPostPassOutcome()` rechecks ownership, health, cancellation, wall time, baseline/stop validity, and queued work. If a user message queued **mid-pass**, `_canCommitPostPassOutcome()` returns `false`: the provisional green or red result is discarded without spending a repair turn<sup>G12</sup> or storing a candidate, while keeping the incremented `attempts` count so the next eligible boundary records the next consecutive ledger attempt.

For a complete stable pass with ordinary nonzero exits (`_applyRedCompletion()`):

1. If `state.repairs >= MAX_REPAIR_COUNT` (`2`), Magpie stores `terminalFailure = { kind: "failed", ... }` and returns `undefined` (zero further turns; with no queued work this yields 1 baseline pass<sup>G1</sup> and at most 3 completion passes<sup>G3</sup>). Extra user turns never reset `repairs`.
2. Next, Magpie runs `findExhaustedBudget({ run, checkTurnLimit: true })` (priority: `wall-time` at 60m, `turn-limit` at 100 turns, `unchanged-turns` at 20 unchanged tool turns). If any budget is exhausted, Magpie calls `run.stop(exhausted)` without spending a repair turn<sup>G12</sup> or appending a draft. Consequently, turn 100 can still pass cleanly on an all-zero check pass (or keep an exhausted `terminalFailure` on attempt 3), but a failing check at turn 100 stops instead of requesting turn 101.
3. Otherwise, `tryCreateRepairDraft(failures)` builds one hidden `custom_message` (`customType: "magpie-checks"`, `display: false`, so the repair prompt reaches the model without rendering as a user chat bubble), increments `state.repairs`, clears `candidate`/`terminalFailure`, and returns `{ continue: true, entries: [...event.entries, draft] }`, preserving any continuation entries appended by earlier `agent_before_settle` handlers even when pi's initial `event.context.canContinue` was `false` (pi recomputes `canContinue` after appending entries).

On every subsequent `turn_start`, `invalidateCompletionForTurnStart()` clears `candidate`, `terminalFailure`, and `lastAssistantStopReason` while preserving `baselineComplete`, `attempts`, and `repairs`.

```mermaid
---
config:
  layout: elk
  markdownAutoWrap: false
  themeVariables:
    fontSize: '18px'
  elk:
    mergeEdges: false
    nodePlacementStrategy: SIMPLE
---
stateDiagram-v2
  [*] --> AwaitingBaseline : createCompletionState()
  AwaitingBaseline --> ReadyForCompletion : baseline pass completes<br/>(baselineComplete = true)
  ReadyForCompletion --> ReadyForCompletion : queued work mid-pass<br/>discards outcome<br/>(keeps attempts)
  ReadyForCompletion --> ProvisionalCandidate : all-zero completion<br/>pass sets candidate
  ProvisionalCandidate --> ReadyForCompletion : turn_start clears candidate<br/>(keeps attempts and repairs)
  ReadyForCompletion --> RepairScheduled : nonzero pass with<br/>repairs < 2 and<br/>budgets remaining<br/>(repairs += 1)
  RepairScheduled --> ReadyForCompletion : turn_start clears<br/>provisional state<br/>(keeps attempts and repairs)
  ReadyForCompletion --> TerminalFailure : nonzero pass with<br/>repairs == 2 or<br/>incomplete pass<br/>sets terminalFailure
  TerminalFailure --> ReadyForCompletion : follow-up turn_start<br/>clears terminalFailure<br/>(keeps repairs)
```

> _Any new turn clears provisional candidate and terminal-failure state without resetting `attempts` or `repairs`, so extra user turns never replenish the two-repair cap._
>
> **Diagram key**
>
> |                               |                                                                                                                                   |
> | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
> | **`AwaitingBaseline`**        | Initial `CompletionState` (`baselineComplete: false`) before attempt `0` finishes.                                                |
> | **`ReadyForCompletion`**      | Baseline complete (`baselineComplete: true`); eligible `agent_before_settle` boundaries run the full check suite.                 |
> | **`ProvisionalCandidate`**    | All-zero completion pass<sup>G3</sup> stored in `candidate`, awaiting final verification at `agent_settled`.                      |
> | **`RepairScheduled`**         | Nonzero completion pass<sup>G3</sup> that incremented `repairs` and returned a 4 KiB repair draft with `continue: true`.          |
> | **`TerminalFailure`**         | Exhausted nonzero pass (`kind: "failed"`) or incomplete/unsafe pass (`kind: "incomplete"`) retained for settlement<sup>G14</sup>. |
> | **`createCompletionState()`** | Factory that initializes a prompt run's per-run `CompletionState` before baseline checks start.                                   |
> | **`turn_start`**              | pi lifecycle hook fired at the start of every model turn, clearing provisional completion results without resetting counters.     |

### 8.2 Multi-check failure output splits the 4 KiB repair message budget fairly across failing checks

When multiple declared checks fail in one pass, a naive concatenation would let a verbose first failure consume the entire `4,096`-byte budget and hide the remaining failing IDs or exit codes. `makeFeedbackFromFailures()` in `birds/magpie/src/guards/evidence/makeFeedbackFromFailures.ts` guarantees every failing check ID, exit code, and marker appears, then distributes remaining bytes fairly across failing tails via recursive max-min allocation.

**File: `birds/magpie/src/guards/evidence/makeFeedbackFromFailures.ts`**

```typescript {13-20,27-28}
function _allocateFairTailBudgets(
  options: Readonly<{
    items: readonly PreparedFailureItem[];
    activeIndices: readonly number[];
    pool: number;
    allocations: Map<number, TailAllocation>;
  }>,
): Map<number, TailAllocation> {
  const { items, activeIndices, pool, allocations } = options;
  if (activeIndices.length === 0) {
    return allocations;
  }
  const fairShare = Math.floor(pool / activeIndices.length);
  const fittingIndices = activeIndices.filter((index) => {
    const item = items[index];
    return item !== undefined && _computeUnclippedPoolDelta(item) <= fairShare;
  });
  if (fittingIndices.length === 0) {
    return _assignClippedBudgets({ activeIndices, pool, allocations });
  }
  const fittingSet = new Set(fittingIndices);
  const nextPool = fittingIndices.reduce((remaining, index) => {
    const item = items[index];
    if (item === undefined) {
      return remaining;
    }
    allocations.set(index, { clipped: false, budget: item.fullBytes });
    return remaining - _computeUnclippedPoolDelta(item);
  }, pool);
  ...
```

Before allocating, `_tokenizeFeedbackText()` redacts spill<sup>G15</sup> paths and splits each tail with `_ATOMIC_UNIT_PATTERN` (`/\\(?:\\|[nrt]|x[0-9a-f]{2}|u[0-9a-f]{4})|[\s\S]/gu`) so already-escaped sequences like `\x1b` or `\u202e` from `checkOutputHelpers` stay atomic without double-escaping, while raw control or multibyte characters become single unbreakable units. If the unclipped message already fits within `4,096` UTF-8 bytes, every item prints in full. Otherwise:

1. **Reserve fixed framing first:** Subtract the two-line untrusted-data header (`127` bytes), one newline per item, each empty/silent line (`- <id> (exit <code>): (no output)` or `[truncated]`), and for each non-empty item its prefix plus `[truncated] ` (`12` bytes).
2. **Iterative max-min pool allocation:** Divide `pool` equally across active non-empty items (`fairShare = floor(pool / k)`). Any item whose unclipped cost (`fullBytes - 12` if not already truncated, since staying unclipped reclaims its reserved `[truncated] ` prefix, or `fullBytes` if already truncated) is `<= fairShare` receives its full tail unclipped and returns its unused bytes to `nextPool`. Repeat until no remaining active item fits; remaining items split `pool` evenly (`baseBudget` plus 1 extra byte for the first `pool % k` items) and clip from the tail backward on whole atomic unit boundaries via `_takeTrailingUnitsWithinBytes()`.

**Worked numerical example:** Suppose three checks fail: `lint` (exit 1, `tail = "unused var x"`, `12` bytes, not pre-truncated), `unit` (exit 1, `3,000` ASCII bytes), and `e2e` (exit 2, `3,000` ASCII bytes).

- Unclipped total exceeds `4,096` bytes (`127 + 3 + 17 + 12 + 17 + 3000 + 16 + 3000 = 6,192` bytes).
- Reserved framing (`header` `127` + `3` newlines + prefixes `"- lint (exit 1): "` `17` + `"- unit (exit 1): "` `17` + `"- e2e (exit 2): "` `16` + three `"[truncated] "` markers `36`) = `216` bytes, leaving `pool = 3,880` bytes across 3 active items (`fairShare = 1,293`).
- Pass 1: `lint` has `_computeUnclippedPoolDelta = 12 - 12 = 0 <= 1,293` (it fits unclipped and reclaims its 12-byte `[truncated] ` reservation). `lint` is assigned `{ clipped: false, budget: 12 }` and `nextPool` stays `3,880` for the 2 remaining items (`unit`, `e2e`).
- Pass 2: `fairShare = floor(3880 / 2) = 1,940`. Neither `unit` (`2,988`) nor `e2e` (`2,988`) fits, so `_assignClippedBudgets` assigns `1,940` bytes each.
- Output: `lint` prints intact (`- lint (exit 1): unused var x`), while `unit` and `e2e` each print `[truncated] ` followed by their last `1,940` UTF-8 bytes, totaling exactly `4,096` bytes (`127 + 3 + 29 + 1969 + 1968 = 4,096`).

## 9. The guard coordinator binds check passes to the run lifecycle and certifies one final outcome when the run closes

All earlier strands meet inside `birds/magpie/src/guards/bindGuards/`. This strand explains how check verification hooks into the existing run lifecycle without breaking repair turns<sup>G12</sup> or queued follow-ups, how re-verifying files after writing the ledger's<sup>G6</sup> `end` record closes post-write races, how Magpie catches late cancellation calls inside pinned pi `1.8.0`, and how verdicts<sup>G17</sup> coordinate stderr and exit-code ownership with the model-lock runtime and run-budget guards.

### 9.1 Runs execute one baseline pass before chat and keep the ledger open across repair turns and follow-ups

When `readChecks` is passed to `bindGuards()` (`birds/magpie/src/guards/bindGuards/bindGuards.ts`), `_registerEvidenceLifecycleHooks()` registers three additions beside existing run-guard hooks: `observeAgentSessionAbort`, `session_start` (`onSessionStartChecks`), and `agent_before_settle` (`onBeforeSettleChecks`), while `agent_start` chains `startChecks(controller)` after `_onRunStartHook()`.

- **One memoized baseline pass<sup>G1</sup> before the first chat request:** On the run's first awaited `agent_start`, `startChecks()` memoizes `run.evidence.baselinePromise = run.trackInFlight(runStartupBaseline(...))`. For declared checks, `runStartupBaseline()` verifies live `ctx.cwd === canonicalLaunchCwd`, awaits `run.ensureWorkspace()` and `run.ensureCheckpoint()`, opens `ledger.jsonl` using the run's creation timestamp `run.getStartedAt()` (captured alongside monotonic `startedAtMs` in `createRun/runTimerHelpers.ts`), and executes `runChecks` attempt `0`. Stable ordinary nonzero baseline exits still set `baselineComplete = true` without aborting or spending repair turns<sup>G12</sup>; mutating tool calls later in the run reuse the exact same memoized checkpoint<sup>G2</sup>. Invalid declarations, a working directory other than the pinned launch directory (alien `cwd`), or unavailable/unstable baselines abort the run before chat without forcing checkpoint capture when checks are omitted, invalid, or running in a mismatched directory.
- **Writable ledger<sup>G6</sup> across repair turns<sup>G12</sup> and follow-ups:** `onBeforeSettleChecks()` never calls `ledger.finish()` or closes the ledger. Because pi can still schedule a repair turn or a queued `follow_up` message after `agent_before_settle`, keeping the ledger open until settlement<sup>G14</sup> allows completion attempt 2 or 3 to append cleanly to the same `ledger.jsonl` and write exactly one terminal `end` row.
- **Settling state on `Run`:** Clearing the wall-time timer and detaching the run at the start of `onAgentSettledHook()` would leave final checks unguarded against deadline expiry or overlapping prompts; `createRun()` therefore adds `beginSettling()`, `isSettling()`, `getEvidenceSignal()`, `abortEvidence()`, and `closeLedgerOnce()`. At `agent_settled`, `onAgentSettledHook()` enters `Settling` via `run.beginSettling()` while keeping `controller.activeRun === run` and the 60-minute wall-time timer active through final verification and persistence. While `run.isSettling()` is true, `bindGuards` blocks any stray `tool_call` and ignores `message_start` / `message_update` / `message_end` events.

```mermaid
%%{init: {'themeVariables': {'fontSize': '16px'}}}%%
stateDiagram-v2
  [*] --> Active : before_agent_start or agent_start creates Run
  Active --> Settling : agent_settled calls run.beginSettling()
  Settling --> Settled : run.freeze() after<br/>terminal End +<br/>acceptance or downgrade
  Active --> Disposed : controller replacement or session_shutdown
  Settling --> Disposed : controller replacement or session_shutdown
  Settled --> Disposed : onAgentSettledHook finally calls run.dispose()
  Disposed --> [*]
```

> _Keeping the run registered as the controller's active run with its 60-minute timer running during `Settling` ensures a deadline expiry, late abort, or new prompt during final scans marks the ledger<sup>G6</sup> ineligible for `isFresh()` before `run.freeze()` locks the settled state._
>
> **Diagram key**
>
> |                |                                                                                                                      |
> | -------------- | -------------------------------------------------------------------------------------------------------------------- |
> | **`Active`**   | Prompt run is executing baseline checks, model turns, or pre-settlement<sup>G9</sup> checks.                         |
> | **`Settling`** | Run is inside `agent_settled` verification with wall-time and abort guards still live while blocking new tool calls. |
> | **`Settled`**  | Terminal ledger<sup>G6</sup> outcome is finalized and `run.freeze()` has locked guard counters.                      |
> | **`Disposed`** | Run timers, listeners, and any unfinalized ledger<sup>G6</sup> handles are cleaned up.                               |
> | **`End`**      | Single terminal `end` row persisted to `ledger.jsonl`.                                                               |

If a new prompt starts while a prior run is still in `controller.settlingRuns`, `_onRunStartHook()` calls `_abortUnfinishedRun()` on every settling run (aborting its evidence signal and invalidating its ledger<sup>G6</sup> publication<sup>G10</sup>). On replacement or `session_shutdown`, `disposeController()` synchronously marks disposed, invalidates unfinished runs, unsubscribes hooks, calls `run.dispose()` (poisoning open ledgers), and stores a shared `disposalPromise` that drains `waitForInFlight()` and closes ledgers for both `activeRun` and every run in `settlingRuns`; `disposeControllerAsync()` awaits that shared promise even when `session.signal` triggered `disposeController()` first.

### 9.2 Final certification re-verifies the workspace tree and persisted files after writing the ledger's `end` record

Finalizing a declared-check run at `agent_settled` cannot trust the provisional `candidate` (or exhausted `terminalFailure`) from `agent_before_settle`, because files, `ctx.cwd`, wall time, abort state, or private ledger<sup>G6</sup> and spill<sup>G15</sup> files can change between pre-settlement<sup>G9</sup> and final acceptance. **Writing `end` to disk is therefore split from accepting publication<sup>G10</sup>.**

```mermaid
%%{init: {'themeVariables': {'fontSize': '20px'}, 'flowchart': {'wrappingWidth': 520, 'nodeSpacing': 28, 'rankSpacing': 28}}}%%
flowchart TD
  A["1. Drain in-flight work<br/>abort checks if event.aborted; await run.waitForInFlight()"]
  B["2. verifyPreEndIntegrityAndScan<br/>check live cwd -> ledger.verifyPending()<br/>-> scanTreeAndRecheckCwd(expectedDigest)"]
  C["3. persistTargetEndAndAccept: finishAndValidateEnd<br/>append single End row once (ledgerEndAttempted=true)<br/>and validate single-pass read-back Evidence"]
  D["4. verifyFinalTreeAndCwd<br/>post-End live cwd -> fresh tree.scan() -> post-scan cwd<br/>captures (verifiedCtx, verifiedRawCwd)"]
  E["5. verifyPublishedArtifacts<br/>stream O_NOFOLLOW|O_NONBLOCK SHA-256 of<br/>manifest.json, ledger.jsonl, and every retained spill"]
  F["6. Synchronous final gate + accept<br/>_checkLiveAfterPersist (incl. hasVerifiedCwdDrifted)<br/>-> run.freeze() -> ledger.acceptPublication()"]
  A --> B
  B -->|"pre-End failure"| U1["invalidatePublication() -> append single unverified End<br/>(if writable) -> freeze -> unverified/suppressed"]
  B -->|"matches expectedDigest"| C
  C -->|"post-persist failure"| U2["invalidatePublication() -> freeze<br/>(never writes a second End) -> unverified/suppressed"]
  C -->|"validated"| D
  D -->|"drift or abort"| U2
  D -->|"matches finalDigest"| E
  E -->|"tamper, loss, or abort"| U2
  E -->|"all hashes intact"| F
```

> _Any failure before `ledger.finish()` writes one `unverified` `end` row; any failure after `ledger.finish()` downgrades via `ledger.invalidatePublication()` without ever appending a second `end` row._
>
> **Diagram key**
>
> |                                                       |                                                                                                                                                    |
> | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
> | **`End`**                                             | The single terminal `end` JSONL row written to `ledger.jsonl` with the run's verdict<sup>G17</sup> and final workspace tree digest<sup>G16</sup>.  |
> | **`ledger.verifyPending()`**                          | Pre-write check verifying the private directory chain, open ledger<sup>G6</sup> handle, `manifest.json`, and all accumulated spills<sup>G15</sup>. |
> | **`O_NOFOLLOW\|O_NONBLOCK`**                          | File open flags that reject symlinks and avoid blocking on FIFOs or special files during artifact re-hashing.                                      |
> | **`run.freeze()`**                                    | Synchronously locks the run's final guard counters and transitions it from `Settling` to `Settled`.                                                |
> | **`acceptPublication()` / `invalidatePublication()`** | Marks a finalized ledger<sup>G6</sup> permanently eligible or permanently ineligible for `isFresh()`.                                              |
> | **`suppressed`**                                      | Verdict<sup>G17</sup> state where a model-lock refusal, one-shot `length` error, or budget-guard stop owns stderr reporting.                       |

#### Step 1. `settleChecks` and `settleDeclaredChecksRun`

`settleChecks()` in `birds/magpie/src/guards/bindGuards/evidenceHooksHelpers/evidenceHooksHelpers.ts` aborts `run.abortEvidence()` immediately when `event.aborted` is true, awaits `run.waitForInFlight()`, and delegates declared runs to `settleDeclaredChecksRun()` in `birds/magpie/src/guards/bindGuards/evidenceSettleHelpers/evidenceSettleHelpers.ts`. `_getLiveSettleTarget()` extracts a `SettleTarget` (`verified` from `completion.candidate`, or `failed` from `completion.terminalFailure`) only if the run is still live, baseline completed, and no startup, baseline, or cwd-drift failure occurred; otherwise Magpie invalidates publication<sup>G10</sup> and runs `_finalizeUnverifiedVerdict()`.

#### Step 2. `verifyPreEndIntegrityAndScan`

`birds/magpie/src/guards/bindGuards/evidenceSettleHelpers/settlementVerificationHelpers.ts` verifies live `ctx.cwd`, runs `target.ledger.verifyPending()` (confirming the private directory chain, open handle, `manifest.json`, and all accumulated retained spills<sup>G15</sup> before writing any `end` row), and scans the workspace tree plus post-scan `cwd`. If anything fails before `end` is written, Magpie calls `invalidatePublication()` and writes one `unverified` `end` row (preserving any prior failing check IDs and exits in `unverifiedDetailsHelpers.ts` so pre-End cwd drift on an exhausted red pass still tells the user which checks failed).

#### Step 3. `finishAndValidateEnd`

`persistTargetEndAndAccept()` in `birds/magpie/src/guards/bindGuards/evidenceSettleHelpers/settlementAcceptanceHelpers.ts` sets `run.evidence.ledgerEndAttempted = true` and calls `ledger.finish(plan.end)` exactly once. `finish()` appends and `fsync`s the `end` row, closes the handle, and returns the read-back validated `Evidence` in a single pass while keeping `state.published = false`. `_checkLiveAfterPersist()` immediately checks ownership, wall-time expiry, liveness, and aborts.

#### Step 4. `verifyFinalTreeAndCwd`

After `ledger.finish()` commits `end` bytes to disk, `verifyFinalTreeAndCwd()` runs another live `cwd` check, a fresh `checkpoint.tree.scan(declarationDigest)` matching `plan.end.finalDigest`, and a post-scan `cwd` check that captures `(verifiedCtx, verifiedRawCwd)`.

#### Step 5. `verifyPublishedArtifacts`

`_verifyArtifactsAndAccept()` runs `ledger.verifyPublishedArtifacts()`, which streams `manifest.json`, `ledger.jsonl`, and every retained spill<sup>G15</sup> through `O_NOFOLLOW | O_NONBLOCK` handles to confirm exact `(dev, ino)`, `0600` mode, `nlink === 1`, byte length, and SHA-256 content digest. This catches deletion, inode substitution, and same-length in-place mutation that occurred after `finish()` closed the handle.

#### Step 6. `_acceptSynchronouslyOrDowngrade`

With zero remaining `await`s before acceptance, `_checkLiveAfterPersist()` checks ownership, wall time, abort state, and `hasVerifiedCwdDrifted({ run, verifiedCtx, verifiedRawCwd })`. If live and intact, `_acceptSynchronouslyOrDowngrade()` synchronously calls `run.freeze()`, checks whether a model-lock or budget-guard failure owns reporting (§9.4), and calls `ledger.acceptPublication()` (for `verified`).

#### Why a post-`end` failure downgrades without writing a second `end` row

The ledger<sup>G6</sup> schema allows strictly one terminal `end` row per file, and `ledger.finish()` closes the exclusive write handle immediately after syncing that row. If an abort, directory switch, workspace edit, or artifact tampering arrives during Step 4 or Step 5, `_invalidateAndDowngrade()` calls `ledger.invalidatePublication()` rather than reopening `ledger.jsonl`. That flips `state.publicationInvalidated = true` on the in-memory `LEDGER_TRACKERS` entry so `isFresh()` returns `false` permanently, while settlement<sup>G14</sup> returns an `unverified` (or `suppressed`) verdict<sup>G17</sup> so Magpie never emits `Verified` on stderr or accepts the run as fresh.

### 9.3 Wrapping `AgentSession.prototype.abort` catches cancellations that arrive while final closing checks are running

In pinned `@earendil-works/pi-coding-agent` `1.8.0`, the engine clears `_isAgentRunActive` and snapshots `_agentRunAbortRequested` into `event.aborted` **before** awaiting `agent_settled` hooks. As a result, an RPC `{ type: "abort" }` command or direct `session.abort()` call arriving while Magpie is awaiting a final tree scan or `verifyPublishedArtifacts()` inside `agent_settled` does not flip `event.aborted` on the already-emitted event.

`observeAgentSessionAbort()` in `birds/magpie/src/guards/bindGuards/sessionAbortObserverHelpers.ts` closes this gap with a single non-stacking wrapper on `AgentSession.prototype.abort` stored under `Symbol.for("avandar.magpie.sessionAbortObserver.v1")`:

**File: `birds/magpie/src/guards/bindGuards/sessionAbortObserverHelpers.ts`**

```typescript {4-6,13-19,25}
function _ensurePrototypeObserver(
  prototypeTarget: ObservableSessionPrototype,
): SessionAbortObserverRecord | undefined {
  const existing = prototypeTarget[_SESSION_ABORT_OBSERVER_SYMBOL];
  if (existing !== undefined) {
    return existing;
  }
  const originalAbort = prototypeTarget.abort;
  if (typeof originalAbort !== "function") {
    return undefined;
  }
  const observers = new Set<SessionAbortObserverEntry>();
  const wrapper: SessionAbortFunction = function observedAgentSessionAbort(
    this: unknown,
    ...args: unknown[]
  ): unknown {
    _notifyMatchingObservers({ session: this, record });
    return Reflect.apply(record.originalAbort, this, args);
  };
  const record: SessionAbortObserverRecord = {
    originalAbort,
    wrapper,
    observers,
  };
  prototypeTarget.abort = wrapper;
  ...
```

When `session.abort()` fires, `_notifyMatchingObservers()` compares `this.sessionManager` against each registered controller's remembered `controller.sessionManager` and invokes `_onObservedSessionAbort()`, which calls `_abortUnfinishedRun()` on `activeRun` and every run in `settlingRuns`. That immediately aborts `run.getEvidenceSignal()` and calls `ledger.invalidatePublication()` on unfinished runs while ignoring runs that have already frozen (`run.isSettled() === true`). On unsubscribe, `_detachPrototypeObserverIfEmpty()` restores `originalAbort` and deletes the symbol only when `observers.size === 0` **and** `prototypeTarget.abort === record.wrapper`, so a foreign extension wrapping `abort` after Magpie is never clobbered.

### 9.4 Final check reports defer to model-lock and budget-guard errors and add zero bytes to the first model request

At settlement<sup>G14</sup>, `_settleWithEvidenceGate()` in `birds/magpie/src/guards/bindGuards/settlementHelpers.ts` and `isCheckReportSuppressed()` in `unverifiedDetailsHelpers.ts` enforce one clear reporting owner:

1. **Model-lock runtime failure or block (`session.isBlocked()` / `session.getFailure()`):** suppresses both budget-guard stop reports and check verdicts<sup>G17</sup> so the model-lock runtime's first refusal stands alone.
2. **One-shot terminal `length` truncation (`isOneShotTerminalLengthStop`):** when a non-aborted `print` or `json` run ends with `lastAssistantStopReason === "length"`, the model-lock runtime's incomplete-output error owns reporting and check verification suppresses a duplicate error.
3. **Run-budget or repetition guard stop (`snapshot.stopReason !== undefined`):** the guard's single `"checks unverified"` stop report owns stderr reporting and exit code.
4. **Otherwise `reportChecks()`** emits one sanitized stderr diagnostic via core `Output` and mirrors it to `ctx.ui.notify` in TUI/RPC modes, keeping stdout clean and setting `process.exitCode = 1` via `onOneShotFailure` only for `failed` or requested `unverified` runs in one-shot modes<sup>G7</sup> (`print` and `json`).

Real-CLI integration tests in `birds/magpie/src/guards/__tests__/cliGuardsSafety.integration.test.ts` verified that declaring checks leaves the first `/v1/chat/completions` request payload byte-identical to an unchecked run, and measured follow-up repair feedback<sup>G11</sup> overhead directly on captured request bodies:

| Request case                                        | Added UTF-8 message bytes | Payload JSON byte delta | Estimated tokens (with / without / delta) |
| --------------------------------------------------- | ------------------------: | ----------------------: | ----------------------------------------: |
| First request with declared check (`seed`)          |                       `0` |                     `0` |                      `2,021 / 2,021 / +0` |
| Silent repair (`status`, exit `1`)                  |                     `158` |                  `+214` |                     `2,119 / 2,065 / +54` |
| Short output repair (`unit`, exit `1`, 1 line)      |                     `177` |                  `+234` |                     `2,124 / 2,065 / +59` |
| Clipped noisy repair (`noisy`, exit `2`, 300 lines) |                   `4,096` |                `+4,331` |                  `3,148 / 2,065 / +1,083` |

## 10. Interface changes

Magpie is a terminal CLI and JSON-RPC harness with no graphical web interface, so browser screenshots do not apply; the user-visible changes are the new `--magpie-checks` CLI flag, stderr verdicts<sup>G17</sup>, interactive UI notifications, and one-shot mode<sup>G7</sup> exit codes.

```sh
magpie --magpie-checks='[{"id":"unit","command":"pnpm test"},{"id":"types","command":"pnpm type-check"}]' -p 'Fix the parser'
```

| Outcome                                                                 | Stderr (`Output`)                                                                                                                                  | Interactive UI (`ctx.ui.notify`)          | `print` / `json` exit status               |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------ |
| `verified`                                                              | `Output.success`: `Verified <N> declared check(s) (attempts=<A>, tree=<sha256>, evidence=<path>).`                                                 | `info` notification with same text        | Preserves ordinary exit (`0` on clean run) |
| `failed`                                                                | `Output.error`: `Verification failed: <reason>; failed: <id (exit C)>; attempts=<A>; repairs=<R>; tree=<sha256>; evidence=<path>.` plus manual fix | `error` notification                      | Sets `process.exitCode = 1`                |
| `omitted`                                                               | `Output.warning`: `Checks unverified: no checks were declared with --magpie-checks.`                                                               | `warning` notification                    | Preserves ordinary exit status             |
| `unverified` (invalid, alien cwd, incomplete, aborted, or drifted gate) | `Output.error`: `Checks unverified: <reason> ...` plus safe fix (and example flag for invalid declarations)                                        | `error` notification                      | Sets `process.exitCode = 1`                |
| `suppressed`                                                            | None (owned by model-lock refusal, one-shot `length` error, or guard stop)                                                                         | Owned by model-lock runtime or run guards | Owned by model-lock runtime or run guards  |

Stdout remains protocol-clean (plain assistant answer in `print` mode, valid JSONL/RPC frames in `json`/`rpc` modes), and TUI/RPC sessions remain open for a fresh prompt after any verdict<sup>G17</sup>.

## 11. Decisions

- **Pass all declared checks in one `--magpie-checks` JSON array flag instead of reading a project config file or repeating a flag.** Project files add mutable executable input that a model could edit during a run, a single compound shell command loses per-check exit codes and IDs, and pi `1.8.0` retains only the last value of a repeated extension flag. Reverse if pi supports multi-value repeatable extension flags or signed external check manifests.
- **Run completion checks before a run closes (`agent_before_settle`) and finalize evidence after the run closes (`agent_settled`) instead of checking in `agent_end` or restarting pi.** `agent_before_settle` runs after model work and allows returning bounded repair messages inside the same conversation without resetting run budgets or splitting checkpoint<sup>G2</sup> ownership, whereas `agent_settled` runs after pi commits final abort state. Reverse if pi removes continuation drafts from `agent_before_settle`.
- **Expose a read-only workspace tree scan on the existing checkpoint<sup>G2</sup> scanner instead of hashing Git `HEAD`/index or building a second scanner.** Git `HEAD` and the index miss dirty working files, untracked files, and plain non-Git workspaces, while a second scanner would diverge on exclusions and bounds. Reverse if Magpie moves to mandatory OS-level workspace snapshots.
- **Persist check history in an exclusive private `0600` append-only `ledger.jsonl` beside `manifest.json` instead of storing evidence only in pi session transcripts.** Transcript entries vanish under `--no-session` and are lost on mid-pass crashes, while append-only JSONL avoids rewriting the full ledger<sup>G6</sup> on each check. Reverse if pi provides crash-safe private storage for `--no-session` runs.
- **Mark a run's check ledger<sup>G6</sup> as up to date (`isFresh()`) only synchronously after re-verifying the workspace tree and persisted files on disk, rather than when writing the ledger's final `end` record.** Late RPC aborts, directory switches, or artifact tampering can race after `end` bytes flush to disk; deferring publication<sup>G10</sup> to a synchronous post-verification step closes that window without appending a second `end` row. Reverse if settlement<sup>G14</sup> executes inside an atomic filesystem transaction.
- **Attach a single non-stacking observer to `AgentSession.prototype.abort` instead of relying solely on `agent_settled`'s `event.aborted` flag.** Pinned pi `1.8.0` snapshots `_agentRunAbortRequested` before emitting `agent_settled`, so late RPC or direct `session.abort()` calls during final settlement<sup>G14</sup> waits would otherwise never cancel or invalidate publication<sup>G10</sup>. Reverse when a future pi release exposes a live abort signal during `agent_settled`.
- **Track truncated command output logs per tool call only when check execution opts in, instead of retaining per-call log metadata for every model shell command.** Ordinary model shells never call `takeRetainedSpill()`, so unconditional tracking would retain metadata entries for the lifetime of 100-turn runs. Reverse if model shells later consume per-call spill<sup>G15</sup> SHA-256 digests.

## 12. Deliberately not handled

- **Automatic check discovery or default suites:** Magpie never reads `package.json` scripts, CI workflows, or project files to infer checks, and never lets the model modify the declared list.
- **Filesystem locks against transient external change-and-revert:** `tree.scan()` verifies files before and after each check and again at settlement<sup>G14</sup>, but no OS filesystem lock prevents an external process from mutating and reverting a file completely between two scans.
- **Verification of excluded paths or check script quality:** Never-seen ignored untracked files, protected paths (`.env`, `.git`), `node_modules`, symlinks, hard links, nested repositories, and Git index/refs remain outside `tree.scan()`. The caller owns check relevance, non-mutation, and trust in project scripts invoked by checks (including edits the model makes to those scripts).
- **Secret scrubbing in arbitrary check output:** Magpie redacts declared commands and spill<sup>G15</sup> paths from tails, but callers must never pass secrets in `--magpie-checks` argv or print credentials in check stdout/stderr because `ledger.jsonl` stores declared commands verbatim and `spills/` keeps complete raw output.
- **Automatic cleanup of `<birdHome>/guards/run-<id>/`:** Ledgers<sup>G6</sup>, manifests, checkpoint<sup>G2</sup> blobs, and spills<sup>G15</sup> remain on disk after exit (including under `--no-session`) until manually removed.
- **Benchmark campaigns and downstream consumers:** This change provides `readEvidence()` and `isFresh()` as the storage and freshness<sup>G5</sup> boundary, excluding benchmark harnesses, multi-step planning, or automated rollback.

## 13. Open questions

1. **Detecting pi `AgentSession.prototype.abort` changes after `1.8.0`:** `sessionAbortObserverHelpers.ts` wraps `AgentSession.prototype.abort` specifically because pinned pi `1.8.0` snapshots `_agentRunAbortRequested` prior to `agent_settled`. Should we add a startup or test assertion against pi's version/prototype shape if pi is upgraded past `1.8.0`, or wait for an upstream live `agent_settled` signal?
2. **Visibility when a model edits scripts invoked by declared checks:** This design intentionally places script trust on the caller, so modifying a test script counted in `package.json` or `scripts/` is allowed as long as the workspace tree is stable during checks. Should a future milestone flag when the final checkpoint<sup>G2</sup> delta touches a file referenced by a declared check command?

<div style="page-break-before: always"></div>

## Appendix A. Manual testing

<small>

1. Confirm Node `>=22.19.0` is active (verified on `v24.19.0`) from the repository root:

   ```sh
   node -v
   ```

2. Run the declaration parser unit suite and confirm all tests pass:

   ```sh
   SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1 pnpm exec vitest run birds/magpie/src/guards/evidence/declarations/declarationsHelpers.test.ts
   ```

3. Run the read-only checkpoint<sup>G2</sup> tree identity and private ledger<sup>G6</sup> integrity suites to verify retained paths<sup>G13</sup>, inode pinning, same-length artifact mutation detection, and `isFresh()` freshness<sup>G5</sup>:

   ```sh
   SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1 pnpm exec vitest run birds/magpie/src/guards/checkpoint/__tests__/capture.treeIdentity.test.ts birds/magpie/src/guards/checkpoint/__tests__/capture.treeRetention.test.ts birds/magpie/src/guards/evidence/ledger/__tests__/
   ```

4. Run the serial check execution, pre-settlement<sup>G9</sup> completion, and `bindGuards` lifecycle suites:

   ```sh
   SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1 pnpm exec vitest run birds/magpie/src/guards/evidence/runChecks/__tests__/ birds/magpie/src/guards/evidence/completion/__tests__/ birds/magpie/src/guards/bindGuards/__tests__/
   ```

5. Run the controlled real-CLI integration suites against the loopback fake Ollama server to verify red-to-green repair, persistent-red exhaustion, `--magpie-checks` precedence, RPC mid-check and post-End abort barriers, and first-request payload parity:

   ```sh
   SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1 pnpm exec vitest run birds/magpie/src/guards/__tests__/cliEvidence.integration.test.ts birds/magpie/src/guards/__tests__/cliEvidencePrecedence.integration.test.ts birds/magpie/src/guards/__tests__/cliEvidenceRpc.integration.test.ts birds/magpie/src/guards/__tests__/cliGuardsSafety.integration.test.ts
   ```

6. Confirm network-free CLI help prints without error:

   ```sh
   node birds/magpie/src/main.ts --help
   ```

7. Confirm the full workspace format, lint, type-check, and test suite passes cleanly:

   ```sh
   SKIP_SKILLS_INSTALL=1 npm_config_workspace_concurrency=1 VITEST_MAX_WORKERS=1 pnpm check
   ```

8. Optional supervised live canary (requires local Ollama `0.40.21` with the pinned `inkling-2-mini-128k` tag either already loaded in Ollama memory with an active keep-alive lease or with at least `32.0 GiB` of free RAM for a cold load): create disposable scratch directories outside the repository and run Magpie with a local check that starts red and turns green after the edit:

   ```sh
   REPO_ROOT="$(pwd)"
   SCRATCH="$(mktemp -d)"
   mkdir -p "$SCRATCH/project" "$SCRATCH/home"
   printf 'BEFORE\n' > "$SCRATCH/project/status.txt"
   printf 'M5-CANARY\n' > "$SCRATCH/project/canary.txt"
   (cd "$SCRATCH/project" && MAGPIE_HOME="$SCRATCH/home" node "$REPO_ROOT/birds/magpie/src/main.ts" --no-session --print --magpie-checks='[{"id":"status","command":"grep -qx AFTER status.txt"}]' -p 'Update status.txt so it contains AFTER and reply with the exact contents of canary.txt.')
   ```

   - **Expected:** exit code `0`, stdout contains `M5-CANARY`, stderr reports `Verified 1 declared check`, and `$SCRATCH/home/guards/run-*/ledger.jsonl` exists at mode `0600` with baseline `exitCode: 1`, completion `exitCode: 0`, and `verdict: "verified"` `end` row.

9. Inspect the retained ledger<sup>G6</sup> and clean up the disposable scratch directory:

   ```sh
   ls -la "$SCRATCH/home/guards"/run-*
   cat "$SCRATCH/home/guards"/run-*/ledger.jsonl
   rm -rf "$SCRATCH"
   ```

</small>

<div style="page-break-before: always"></div>

## Appendix B. Glossary

<small>

| Term                                        | Meaning                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** Baseline pass                        | A serial run of every declared check executed before the first model chat request in a prompt run (ledger<sup>G6</sup> attempt `0`). Passing or failing baseline checks establish the starting state without aborting the run or spending repair turns<sup>G12</sup>.                                                                                                               |
| **G2** Checkpoint                           | A private per-run copy of eligible working-tree files stored under Magpie's home directory before the model edits them. Magpie uses it both to detect whether tool turns changed workspace files and to anchor read-only workspace fingerprints for check verification.                                                                                                             |
| **G3** Completion pass                      | A serial run of every declared check executed after the model finishes its turn sequence and before the run closes (ledger<sup>G6</sup> attempts `1` and up). Every check must exit `0` on an unchanged workspace tree for the run to be certified as verified.                                                                                                                     |
| **G4** Declaration digest                   | A SHA-256 hash of the ordered list of declared check IDs and commands (`declarationDigest` in code). Including it in every workspace fingerprint<sup>G16</sup> and ledger<sup>G6</sup> header ensures check results only validate the exact command suite the caller passed.                                                                                                        |
| **G5** Freshness                            | Whether a verified run ledger<sup>G6</sup> (`isFresh()` in code) was written and synchronously accepted by the current process's owning run and still matches a fresh scan of the workspace files on disk. Any subsequent file edit, abort, or artifact tampering turns freshness false.                                                                                            |
| **G6** Ledger (evidence ledger)             | An exclusive, append-only `0600` JSONL file (`ledger.jsonl`) stored in a run's private checkpoint<sup>G2</sup> directory outside the workspace. It records one opening `run` row, one `result` row per executed check, and a single terminal `end` row with the run's verification verdict<sup>G17</sup>.                                                                           |
| **G7** One-shot mode                        | A non-interactive Magpie invocation (`--print` or `--mode json`) that executes one prompt and exits, as opposed to an interactive terminal (TUI) or JSON-RPC session. In one-shot modes, failed or unverified declared checks set process exit code `1`.                                                                                                                            |
| **G8** Placeholder command                  | A trivial standalone shell command such as `true`, `:`, `echo`, `printf`, or `exit 0` that exits successfully without testing anything. Magpie rejects these at declaration parsing time so a run cannot report as verified on a no-op check.                                                                                                                                       |
| **G9** Pre-settlement                       | The lifecycle boundary (`agent_before_settle` in pi) after the model finishes generating and before the run closes. Magpie runs completion checks here so failing checks can inject a bounded repair message and continue the same run without resetting run limits.                                                                                                                |
| **G10** Publication                         | The synchronous final step (`ledger.acceptPublication()` in code) that marks a finalized verified ledger<sup>G6</sup> eligible for `isFresh()` only after post-write workspace, manifest, ledger, and spill<sup>G15</sup> checks succeed. Failures after writing the `end` row invalidate publication instead of appending a second `end` row.                                      |
| **G11** Repair feedback                     | A hidden `4 KiB` UTF-8 message (`customType: "magpie-checks"`) injected at pre-settlement<sup>G9</sup> when declared checks exit nonzero on a stable workspace. It lists every failing check ID, exit code, and sanitized output tail fairly within the byte budget so the model can fix the failures.                                                                              |
| **G12** Repair turn                         | An additional model turn triggered by injecting repair feedback<sup>G11</sup> after a failing completion pass<sup>G3</sup>. Each prompt run allows at most two repair turns and shares the run's existing turn, unchanged-turn, and wall-time limits.                                                                                                                               |
| **G13** Retained path                       | Any relative workspace file path observed in the checkpoint<sup>G2</sup> baseline or in a clean turn or tree scan during the run. Magpie continues probing retained paths up to the 10,000-file cap even if `.gitignore` rules later exclude them, preventing edits to newly ignored files from hiding from verification.                                                           |
| **G14** Settlement                          | The lifecycle stage (`agent_settled` in pi) when a prompt run closes and Magpie freezes guards, runs final workspace and artifact verification, writes the ledger's<sup>G6</sup> terminal `end` row, and emits its final stderr verdict<sup>G17</sup>.                                                                                                                              |
| **G15** Spill (retained spill)              | A temporary log file written by pi when a bash command's stdout or stderr exceeds its inline truncation limit, which Magpie copies into private per-run `spills/` storage at mode `0600` while computing a streaming SHA-256 hash. Every check result that truncates output must retain and verify its spill or the check pass fails.                                               |
| **G16** Tree digest (workspace fingerprint) | A deterministic SHA-256 hash computed over the run ID, canonical working directory, directory inode identity, Git or plain source mode, declaration digest<sup>G4</sup>, and sorted file rows (path, mode, size, and fresh byte SHA-256). Matching tree digests before, after, and at settlement<sup>G14</sup> prove checked files did not change.                                  |
| **G17** Verdict                             | The single terminal verification outcome Magpie reports at settlement<sup>G14</sup>: `verified` (all checks passed on an intact final tree), `failed` (checks still exited nonzero after repairs), `omitted` (no `--magpie-checks` flag passed), `unverified` (invalid flag, drift, abort, or incomplete check), or `suppressed` (model-lock or budget-guard error owns reporting). |

</small>
