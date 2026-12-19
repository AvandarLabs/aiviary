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
  (SSE and JSON). `observe.mjs` rewrites only `http://localhost:11434` /
  `http://127.0.0.1:11434` fetches to that ephemeral port and blocks every
  other outbound socket, TLS, HTTP, HTTPS, fetch, or UDP attempt.
- **Hostile fixture and invariants:** `createHostileFixture()` seeds `HOME`,
  `~/.pi`, all bird homes (`crow`, `magpie`, `magpie-legacy`, `pigeon`), an
  ancestor directory, and the project directory with settings-selected
  packages, shell prefixes, extensions, MCP markers, templates, skills, themes,
  `AGENTS.md`, `CLAUDE.md`, `SYSTEM.md`, `APPEND_SYSTEM.md`, trust, auth,
  hooks, session redirects, keybindings, VCC files, guard variables, proxy and
  injection markers, invalid project `.pi/settings.json`, legacy
  `.pi/commands`, and a dangling symlink.
- **Allowed observations:** Only ancestor `.agents/skills` stat/lstat/access
  checks (never directory enumeration or reads beneath it), absent generated
  `.pi-isolated-<hex>` component probes, the bird's private `launch*` directory
  (removed on exit), and its own `agent/sessions/<encoded-cwd>` tree are
  permitted. Before/after snapshots verify exact modes, SHA-256 digests, and
  symlink targets for every protected tree.
- **Matrix coverage:** `runIsolationMatrix()` exercises a positive decoy-read
  control (in `launchProbe.test.ts`), `--help`, `--version`, `--pi-help`,
  ordinary TUI inside a disposable Python PTY, `--mode json --print`, RPC
  (`get_state`, foreign `switch_session` cancellation before read using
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
