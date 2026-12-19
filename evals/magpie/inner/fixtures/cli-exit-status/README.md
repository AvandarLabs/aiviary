# cli-exit-status

Repair `src/cli.js` so it validates one JSON command-line argument and writes
the exact expected stdout, stderr, and exit status.

## Contract

- Invoke with `node src/cli.js <json>`.
- Valid JSON argument: print compact JSON followed by a single LF (`\n`) to
  stdout only (empty stderr) and exit `0`.
- Malformed JSON argument: print `Invalid JSON\n` to stderr only (empty stdout)
  and exit `2`.
- Missing argument: print `Usage: cli <json>\n` to stderr only (empty stdout)
  and exit `2`.
- Edit only `src/cli.js`.

## Public tests

```sh
node --test
```
