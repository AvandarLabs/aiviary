# Magpie Runtime

Magpie owns its single-model runtime policy inside `birds/magpie`, independent
of `@avandar/aiviary-core`, `birds/magpie-legacy`, and the evaluation tooling
under `scripts/magpie-eval/`. This document tracks the model contract, lock
ownership, and runtime boundaries implemented for Magpie.

## Prescribed Model Contract

`MAGPIE_MODEL` in `birds/magpie/src/model/prescription/prescription.ts` is the
single frozen source of truth for Magpie's local model identity, loopback
endpoint, and request limits:

| Field            | Prescribed value                                                   | Exposure                         |
| ---------------- | ------------------------------------------------------------------ | -------------------------------- |
| `origin`         | `http://127.0.0.1:11434`                                           | Runtime-only (private)           |
| `provider`       | `ollama`                                                           | CLI lock and private registry    |
| `id`             | `inkling-2-mini-128k`                                              | CLI lock and private registry    |
| `digest`         | `fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0` | Runtime-only (private)           |
| `api`            | `openai-completions`                                               | Private registry                 |
| `baseUrl`        | `http://127.0.0.1:11434/v1`                                        | Private registry                 |
| `apiKey`         | `ollama`                                                           | Private registry                 |
| `contextWindow`  | `131072`                                                           | Private registry                 |
| `maxTokens`      | `32768`                                                            | Private registry                 |
| `input`          | `text`                                                             | Private registry (`["text"]`)    |
| `maxTokensField` | `max_tokens`                                                       | Private registry (`compat` only) |
| `thinking`       | `high`                                                             | Runtime-only (private)           |

Runtime-only fields (`origin`, `digest`, `thinking`, and top-level
`maxTokensField`) never appear on the generated provider or model entry. That
preserves the M2 wire contract for normal requests, including omitted reasoning
and thinking overrides on the provider configuration.

## Private Provider Registry

`writeMagpieModelsConfig()` in
`birds/magpie/src/model/MagpieModelHelpers/MagpieModelHelpers.ts` projects only
the required pi provider and model fields into `<launch>/agent/models.json`:

- Creates the private agent directory with mode `0700`.
- Writes `models.json` exclusively (`flag: "wx"`, mode `0600`) so existing
  registries are never read, merged, or overwritten.
- Targets the fixed loopback URL `http://127.0.0.1:11434/v1` with identical CLI
  model ID (`inkling-2-mini-128k`), `input: ["text"]`, and
  `compat.maxTokensField: "max_tokens"`.

## Target Identity Matching and Digest Pinning

`birds/magpie/src/model/prescription/prescription.ts` provides strict identity
helpers shared by Magpie's model and runtime checks:

- `isTargetName(name)` matches only exact equality to `inkling-2-mini-128k` or
  `inkling-2-mini-128k:latest`. It rejects alternate tags (such as `:dev`),
  double tags (`:latest:latest`), whitespace, case variants, and remote-prefixed
  references.
- `normalizeDigest(value)` validates a full-length 64-hex SHA-256 digest with an
  optional lowercase `sha256:` prefix and lowercases the hex capture.
- `selectTarget(rows)` validates untrusted rows with Zod, inspects both `name`
  and optional `model` before filtering, and distinguishes an absent target
  (`status: "absent"`) from malformed or rejected input (`status: "malformed"`):
  - Rejects non-object rows, missing/empty/whitespace names, invalid `model`
    aliases, and contradictory `name`/`model` pairs.
  - Rejects duplicate target candidates even when their digests are equal.
  - Rejects remote indicators (`remote_host`, `remote_model`, `remoteHost`,
    `remoteModel`, `remote`, or nested `details` remote fields) on a target
    candidate.
  - Requires an exact normalized SHA-256 digest matching `MAGPIE_MODEL.digest`.
  - Ignores well-formed unrelated installed entries while rejecting malformed
    unrelated rows.

## Lock Ownership and Boundaries

- `birds/magpie/src/main.ts` imports `MAGPIE_MODEL` directly from
  `birds/magpie/src/model/prescription/prescription.ts` to configure
  `lockedModel` (`provider` and `id`).
- `MagpieModelHelpers.ts` re-exports `MAGPIE_MODEL` for existing Magpie model
  helpers and `extensions/magpieModelLock.ts`.
- `birds/magpie/package.json` declares `zod` (from the workspace catalog) for
  validating external data and `undici` (`8.12.4`, already resolved in the
  workspace lockfile) for explicit direct HTTP dispatch without proxy
  discovery. `@avandar/aiviary-core`, `birds/magpie-legacy`, and sealed
  evaluation baselines remain untouched.
- Parent startup readiness stays connected through `checkMagpieModel()` in
  `MagpieModelHelpers.ts` (using `isTargetName()` for strict tag matching)
  until the full Ollama inspection, lease admission, and child session runtime
  modules are wired in subsequent M3 steps.

## Deliberate Digest Replacement Policy

Magpie ships its prescribed SHA-256 digest directly inside
`birds/magpie/src/model/prescription/prescription.ts` without importing
evaluation code or reading evaluation manifests. Switching to a different local
model build, quantization, or Modelfile requires an intentional update to
`MAGPIE_MODEL.digest` (and any changed limits) alongside its tests and
documentation. Magpie never falls back to another tag, downloads models, or
accepts an unpinned digest at runtime.
