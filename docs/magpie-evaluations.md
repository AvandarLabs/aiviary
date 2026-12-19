# Magpie M2 Evaluations Runbook

This document records the evaluation suite contracts, fixed schedule, and
sanitized evidence rules for Magpie M2 (decisions D8 through D10).

## Inner repair fixtures (D8)

`evals/magpie/inner/` defines four zero-dependency ESM Node.js mini-repositories
for `smevals@0.2.0` (`eval.yaml` name `magpie-m2-inner`), paired with private
hidden tests and reference implementations kept strictly outside public copies:

| Order | Task ID                 | Sole editable file | Red defect                                                                   |
| ----: | ----------------------- | ------------------ | ---------------------------------------------------------------------------- |
|     1 | `inclusive-date-filter` | `src/filter.js`    | Exclusive `end` boundary in `filterDates(dates, start, end)`                 |
|     2 | `stable-dedupe`         | `src/dedupe.js`    | Last-wins overwrite in `dedupe(records)`                                     |
|     3 | `csv-quoted-fields`     | `src/csv.js`       | Naive `line.split(",")` in `parseRecord(line)`                               |
|     4 | `cli-exit-status`       | `src/cli.js`       | Writes errors to stdout with exit status `0` instead of stderr with exit `2` |

- **Directory layout:**
  - `evals/magpie/inner/eval.yaml`: suite metadata (`name: magpie-m2-inner`).
  - `evals/magpie/inner/tasks/<id>.yaml`: matching `name`, scalar `fixture` ID
    (exported by smevals as `SMEVALS_TASK_FIXTURE`), and literal `prompt`
    stating only the allowed file, documented contract, and `node --test`.
  - `evals/magpie/inner/fixtures/<id>/`: public mini-repo (`package.json`,
    `README.md`, `src/<file>`, `test/public.test.js`) with no dependencies;
    trials never install packages.
  - `evals/magpie/inner/hidden/<id>.test.mjs`: independent `node:test` hidden
    checks introduced only during offline grading after agent shutdown.
  - `evals/magpie/inner/reference/<id>/<file>`: known-good single-file control
    verified outside the agent environment.
  - `evals/magpie/inner/fixtures.v1.json`: post-formatting SHA-256 inventory of
    `eval.yaml`, each task YAML, prompt, sorted public tree entries (relative
    path, type, POSIX mode, SHA-256, byte count), public and hidden verifier
    files, reference file, allowed path, and combined `taskDigest`.
- **Verification helper (`scripts/magpie-eval/fixtures/fixtures.ts`):**
  `loadFixture(id)` validates the ID allowlist, `eval.yaml`, `tasks/<id>.yaml`,
  and every file and mode under `evals/magpie/inner/` against `fixtures.v1.json`
  without following symlinks. `stagePublicFixture()` copies only validated
  regular public entries into a fresh destination and verifies the staged tree
  hash matches `publicTreeHash` identically across both arms. Fixtures remain
  immutable before calibration; hidden and reference bytes are never copied into
  agent workspaces.
