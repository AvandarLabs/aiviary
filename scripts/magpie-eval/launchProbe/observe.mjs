import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { installFsHooks } from "./observeFs.mjs";
import { installNetworkHooks } from "./observeNetwork.mjs";
import { installProcessHooks } from "./observeProcess.mjs";

const rawConfig = new URL(import.meta.url).searchParams.get("cfg");
const config = rawConfig
  ? JSON.parse(Buffer.from(rawConfig, "base64url").toString("utf8"))
  : undefined;

if (config !== undefined && typeof config.logPath === "string") {
  const rawOpenSync = fs.openSync.bind(fs);
  const rawWriteSync = fs.writeSync.bind(fs);
  const rawCloseSync = fs.closeSync.bind(fs);
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const selfExecPath = rawRealpathSync(process.execPath);
  const logPathResolved = resolve(config.logPath);
  const logFd = rawOpenSync(
    logPathResolved,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT,
    0o600,
  );
  const watchPrefixes = Array.isArray(config.watchPrefixes)
    ? config.watchPrefixes.map((prefix) => {
        return String(prefix);
      })
    : [];
  const fakePort =
    typeof config.fakePort === "number" ? config.fakePort : undefined;

  const childUrl = new URL(String(config.observeHref));
  childUrl.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify({ ...config, role: "child" }), "utf8").toString(
      "base64url",
    ),
  );
  const childObserveHref = childUrl.href;

  const emit = (record) => {
    try {
      const line = `${JSON.stringify({
        ...record,
        pid: process.pid,
        role: config.role,
      })}\n`;
      rawWriteSync(logFd, line);
    } catch {
      // Never disturb the observed process if the log sink is closed.
    }
  };

  installFsHooks({ emit, logPathResolved, watchPrefixes });
  installProcessHooks({
    emit,
    rawRealpathSync,
    selfExecPath,
    childObserveHref,
  });
  installNetworkHooks({ emit, fakePort });

  syncBuiltinESMExports();
  const readyRecord = { kind: "ready", argv: process.argv.slice() };
  emit(readyRecord);
  if (config.role === "child" && typeof config.readyPath === "string") {
    try {
      const readyFd = rawOpenSync(
        resolve(config.readyPath),
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT,
        0o600,
      );
      try {
        const line = `${JSON.stringify({
          ...readyRecord,
          pid: process.pid,
          role: config.role,
        })}\n`;
        rawWriteSync(readyFd, line);
      } finally {
        rawCloseSync(readyFd);
      }
    } catch {
      // Never disturb the observed child if the ready sink is unavailable.
    }
  }
}
