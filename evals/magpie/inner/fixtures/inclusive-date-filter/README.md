# inclusive-date-filter

Repair `src/filter.js` so `filterDates(dates, start, end)` filters valid UTC ISO
`YYYY-MM-DD` date strings inclusively between `start` and `end`.

## Contract

- Named export `filterDates(dates, start, end)` in `src/filter.js`.
- Both `start` and `end` endpoints are included.
- Return a new array without mutating `dates`, preserving original order.
- Edit only `src/filter.js`.

## Public tests

```sh
node --test
```
