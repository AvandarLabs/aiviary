/**
 * Deduplicates `records` by `record.id`, keeping the first occurrence of each
 * distinct string or numeric ID in original order without mutation.
 */
export function dedupe(records) {
  const seen = new Set();
  return records.filter((record) => {
    if (seen.has(record.id)) {
      return false;
    }
    seen.add(record.id);
    return true;
  });
}
