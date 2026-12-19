# csv-quoted-fields

Repair `src/csv.js` so `parseRecord(line)` parses a single CSV record into an
array of field strings.

## Contract

- Named export `parseRecord(line)` in `src/csv.js`.
- Support plain unquoted fields, commas inside double-quoted fields, doubled
  double-quotes (`""`) as literal `"` inside quoted fields, trailing empty
  fields, and an empty line returning `[""]`.
- Throw a `SyntaxError` on unclosed quoted fields.
- Edit only `src/csv.js`.

## Public tests

```sh
node --test
```
