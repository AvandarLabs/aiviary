# Magpie M2 Baseline Record

This document records the verification, freeze boundary, and clean reference
wrapper contracts for the Magpie M2 baseline (decisions D6 and D7).

## Real-CLI isolation probe

`scripts/magpie-eval/launchProbe/` provides a test-only harness (`probeLaunch`,
`createHostileFixture`, `snapshotTree`, and `runIsolationMatrix`) that proves
isolation against the actual pinned `@earendil-works/pi-coding-agent` 1.8.0
bundle with no production bypass and no real port takeover:

- **Preload injection (`observe.mjs`):** Loaded via Node `--import` with a
  URL-encoded configuration parameter. It intercepts sync, async, and
  enumeration filesystem calls (`node:fs` and `node:fs/promises`), lock-like
  opens (`O_EXCL` / `*.lock`), child-process creation (`node:child_process`),
  and outbound network attempts (`fetch`, `net`, `tls`, `http`, `https`,
  `dgram`), syncing ESM named bindings with `syncBuiltinESMExports()`. When a
  wrapper spawns the canonical Node executable, the observer records the exact
  unmodified caller argv and env before injecting the child-role preload.
- **Loopback fake Ollama:** An ephemeral in-process HTTP server binds
  `127.0.0.1` on port `0` for `GET /api/tags` and `POST /v1/chat/completions`
  (SSE and JSON). `observe.mjs` intercepts `fetch` (`localhost`, `127.0.0.1`),
  `http.request`/`http.get`, and `net.Socket.prototype.connect` (`localhost`,
  `127.0.0.1`, and `::1`) on port `11434`, redirecting them to that ephemeral loopback port and blocking
  every other outbound socket, TLS, HTTP, HTTPS, fetch, or UDP attempt.
- **Hostile fixture and invariants:** `createHostileFixture()` seeds `HOME`,
  `~/.pi`, all bird homes (`crow`, `magpie`, `magpie-legacy`, `pigeon`), an
  ancestor directory, and the full project directory (including `project`
  itself in `protectedRoots` so newly created siblings are detected) with
  settings-selected packages, shell prefixes, extensions, MCP markers,
  templates, skills, themes, `AGENTS.md`, `CLAUDE.md`, `SYSTEM.md`,
  `APPEND_SYSTEM.md`, trust, auth, hooks, session redirects, keybindings,
  `pi-vcc-config.json` / `.pi/pi-vcc-config.json` (plus `PI_VCC_CONFIG_PATH`),
  `PI_READ_DIR_LIMIT` and `PI_LOOP_*` guard variables (`PI_LOOP_THRESHOLD`,
  `PI_LOOP_WINDOW`, `PI_LOOP_STOP_AFTER`, `PI_LOOP_TEXT_MIN_PERIOD`,
  `PI_LOOP_TEXT_REPEATS`, `PI_LOOP_TEXT`), proxy and injection markers, invalid
  project `.pi/settings.json`, legacy `.pi/commands`, and a dangling symlink.
- **Allowed observations:** Only ancestor `.agents/skills` stat/lstat/access
  checks (never directory enumeration or reads beneath it), absent generated
  `.pi-isolated-<hex>` component probes under `cwd` and its ancestors
  (stat/lstat/access/existsSync only; never created, enumerated, or written),
  `cwd` metadata stats/realpaths, a stat-only `cwd/.git` check during PTY TUI
  runs (used by pi's footer; never permitted on non-TUI runs or read/written),
  the bird's private `launch*` directory
  (removed on exit), and its own `agent/sessions/<encoded-cwd>` tree are
  permitted. Before/after snapshots verify exact modes, SHA-256 digests, and
  symlink targets for every protected tree.
- **Matrix coverage:** `runIsolationMatrix()` exercises a positive decoy-read
  control (in `launchProbe.test.ts`), `--help`, `--version`, `--pi-help`,
  ordinary TUI inside a disposable Python PTY, `--mode json --print`, RPC
  (`get_state`, foreign, symlinked-to-foreign, and dangling-symlink
  `switch_session` cancellation before read using
  `ctx.sessionManager.getSessionDir()`, same-dir `switch_session` restoring the
  locked model, `fork`, `new_session`, and `ctx.reload()`), `-c`, `--session`,
  `--fork`, failed and signalled launches (confirming no leftover `launch*`
  dirs), explicit local choices under `--approve` with literal post-`--` data,
  clean subsequent launch, and unchanged opt-out bird behavior.
- **Engine-help and branding findings:** Probing the real bundle confirmed that
  pi 1.8.0 constructs its resource loader before handling `--help`, so
  `runIsolatedEngineHelp()` forwards `ISOLATED_COMMON_FLAGS` alongside `--help`
  to prevent `AGENTS.md` reads. It also showed that fast session replacement or
  reload invalidates an extension context within 250 ms, so
  `packages/core/extensions/branding.ts` clears its title-reassertion timer on
  `session_shutdown` and guards stale-context callbacks.

## Frozen `magpie-legacy` bird

`birds/magpie-legacy` (`@avandar/magpie-legacy`, private, bin `magpie-legacy`,
root script `pnpm magpie-legacy`) freezes the verified isolated M1 Magpie
implementation without importing from `birds/magpie`, seeding homes, globbing
resources, or running Git at runtime:

- **Source revision:** `6d53a52441eaafd565f6f7297b23d3a5fb84f06d` (the commit
  immediately after the Task 6 real-CLI isolation probe passed).
- **Exact copied inventory:** `package.json`, `tsconfig.json`,
  `vitest.config.ts`, `SYSTEM.md`, `src/{main,main.test,brand,brand.test}.ts`,
  `src/model/MagpieModelHelpers/{MagpieModelHelpers,MagpieModelHelpers.test}.ts`,
  `src/model/restoreMagpieModel/{restoreMagpieModel,restoreMagpieModel.test}.ts`,
  `extensions/magpieModelLock.ts`, and
  `vendor/{LICENSE,read-dir-redirect.ts,repetition-loop-abort.ts}`.
- **Preserved bytes:** `SYSTEM.md` (including its original `Magpie` wording) and
  all three files under `vendor/` are byte-for-byte identical to the source
  snapshot. Only command identity, presentation (`Magpie Legacy`,
  `magpie-legacy`), diagnostics, and tests distinguish the frozen bird.
- **Independent state and pins:** Uses `~/.magpie-legacy` and `MAGPIE_LEGACY_*`
  (never overlapping `~/.magpie` or `MAGPIE_*`), `workspace:*` for
  `@avandar/aiviary-core`, `@earendil-works/pi-coding-agent` `1.8.0`, and
  `@sting8k/pi-vcc` `0.13.1`. Both `.oxfmtrc.json` and `.oxlintrc.json` mirror
  only the two `vendor/*.ts` ignore entries. Discovered automatically by
  `pnpm birds list --bin-dir <dir>` and verified by
  `scripts/magpie-eval/legacyBin/legacyBin.test.ts`.

## Clean `bare-pi` reference wrapper (arm A)

`scripts/magpie-eval/barePi/` implements the evaluation-only entry point for
arm A (`bare-pi`) without bird setup, branding, themes, extensions, or imports
from either bird package:

- **Direct wrapper argv (`buildArmArgv`):** Resolves `"bare-pi"` to
  `["/opt/m2/bin/node", "/opt/m2/workspace/scripts/magpie-eval/barePi/main.ts"]`
  (empty arguments) and `"magpie-legacy"` to
  `["/opt/m2/bin/node", "/opt/m2/workspace/birds/magpie-legacy/src/main.ts", "--mode", "json", "--print"]`.
- **Strict inputs and sterile state:** `runBarePi()` rejects every CLI argument
  and TTY stdin, calls `assertUnoccupiedEvalHome()` before launch so no
  preexisting session or `launch/package` view can be reused, constructs a
  sterile environment (`buildSterileArmEnv()` with UTC, `C.UTF-8`, fixed
  `PATH`, `HOME=/nonexistent`, and `MAGPIE_LEGACY_HOME` for arm B only), and
  provides `readBoundedStdin()` and `validateTaskStdinBytes()` to read piped
  stdin bounded to 1 MiB + 1 byte, validate non-empty, non-whitespace, NUL-free
  UTF-8 task bytes up to 1 MiB, and forward them via `runIsolatedPi()`'s
  optional `stdinInput` (`stdio: ["pipe", "inherit", "inherit"]`). Outside
  containers, `main.ts` reads only the optional
  `MAGPIE_EVAL_HOME` override (defaulting to `/run/m2/home`).
- **Independent provider writer:** `writeBarePiModelsConfig()` exclusively
  writes arm A's Ollama-only `models.json` (`flag: "wx"`, mode `0600`) for
  `ollama/inkling-2-mini-128k` and delegates to core's `runIsolatedPi()` with
  no `bird` and `["--mode", "json", "--print"]`, producing the exact bare child
  argv and a fresh on-disk session under `<home>/agent/sessions/<encoded-cwd>`.
  `barePi.test.ts` verifies stock-only tools (`read`, `bash`, `edit`, `write`),
  zero extensions/branding, exact argv, PATH decoy rejection, corrupt bin
  digest rejection, occupied-home retry rejection, real sessions for both arms,
  and runs `magpie-legacy` through the full Task 6 isolation matrix.
