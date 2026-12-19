const raw = process.argv[2];

if (raw === undefined) {
  process.stderr.write("Usage: cli <json>\n");
  process.exitCode = 2;
} else {
  try {
    const parsed = JSON.parse(raw);
    process.stdout.write(`${JSON.stringify(parsed)}\n`);
    process.exitCode = 0;
  } catch {
    process.stderr.write("Invalid JSON\n");
    process.exitCode = 2;
  }
}
