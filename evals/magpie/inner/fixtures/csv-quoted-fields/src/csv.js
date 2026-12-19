/**
 * Parses a single CSV record line into an array of field strings.
 */
export function parseRecord(line) {
  return line.split(",");
}
