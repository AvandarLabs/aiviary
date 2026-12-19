/**
 * Deduplicates `records` by `record.id`, keeping the first occurrence of each
 * distinct string or numeric ID in original order without mutation.
 */
export function dedupe(records) {
  const byId = new Map();
  records.forEach((record) => {
    byId.set(record.id, record);
  });
  return Array.from(byId.values());
}
