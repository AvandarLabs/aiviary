# stable-dedupe

Repair `src/dedupe.js` so `dedupe(records)` keeps only the first record for each
distinct `id` (string or number) in original order without mutating inputs.

## Contract

- Named export `dedupe(records)` in `src/dedupe.js`.
- Each record is an object with a string or numeric `id`.
- String and numeric IDs are distinct (`1` and `"1"` do not collide).
- Keep the first occurrence in original order; do not mutate `records` or items.
- Edit only `src/dedupe.js`.

## Public tests

```sh
node --test
```
