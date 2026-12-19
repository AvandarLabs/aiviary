const raw = process.argv[2];

if (raw === undefined) {
  process.stdout.write("Usage: cli <json>\n");
} else {
  try {
    const parsed = JSON.parse(raw);
    process.stdout.write(`${JSON.stringify(parsed)}\n`);
  } catch {
    process.stdout.write("Invalid JSON\n");
  }
}
