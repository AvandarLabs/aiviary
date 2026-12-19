/**
 * Parses a single CSV record line into an array of field strings.
 */
export function parseRecord(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  let atFieldStart = true;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (inQuotes) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      continue;
    }
    if (char === ",") {
      fields.push(current);
      current = "";
      atFieldStart = true;
      continue;
    }
    current += char;
    atFieldStart = false;
  }

  if (inQuotes) {
    throw new SyntaxError("Unclosed quoted CSV field.");
  }
  fields.push(current);
  return fields;
}
