/**
 * Filters valid UTC ISO `YYYY-MM-DD` strings inclusively between `start` and
 * `end`, preserving input order without mutating `dates`.
 */
export function filterDates(dates, start, end) {
  return dates.filter((date) => {
    return date >= start && date <= end;
  });
}
