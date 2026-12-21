import { readFile } from "node:fs/promises";
import { SPAWN_RECORD_SCHEMA } from "./cliFixture.constants.ts";
import type { CliSpawnRecord, PreloadConfig } from "./cliFixture.types.ts";
import { parseJsonBody } from "./cliFixtureSseHelpers.ts";

/** Builds preload socket target parsing and argument rewriting helpers. */
function _buildPreloadConnectHelpers(): string {
  return `
function parseConnectTarget(args) {
  const first = args[0];
  if (Array.isArray(first) && typeof first[0] === "object" && first[0] !== null) {
    return { host: first[0].host ?? first[0].path, port: first[0].port };
  }
  if (typeof first === "object" && first !== null) {
    return { host: first.host ?? first.path, port: first.port };
  }
  if (typeof first === "number" || (typeof first === "string" && !Number.isNaN(Number(first)))) {
    return { port: Number(first), host: typeof args[1] === "string" ? args[1] : "127.0.0.1" };
  }
  return { host: first, port: undefined };
}
function rewriteConnectArgs(targetPort, args) {
  const first = args[0];
  if (Array.isArray(first) && typeof first[0] === "object" && first[0] !== null) {
    const updated = { ...first[0], host: "127.0.0.1", port: targetPort, family: 4 };
    delete updated.lookup;
    const copied = [updated, first[1]];
    Object.getOwnPropertySymbols(first).forEach((sym) => { copied[sym] = first[sym]; });
    return [copied, ...args.slice(1)];
  }
  if (typeof first === "object" && first !== null) {
    const updated = { ...first, host: "127.0.0.1", port: targetPort, family: 4 };
    delete updated.lookup;
    return [updated, ...args.slice(1)];
  }
  if (typeof args[1] === "string") {
    return [targetPort, "127.0.0.1", ...args.slice(2)];
  }
  return [targetPort, "127.0.0.1", ...args.slice(1)];
}`;
}

/** Builds preload hooks remapping `127.0.0.1:11434` and allowing the sink. */
function _buildPreloadNetworkHooks(): string {
  return `
function installNetworkHooks(config) {
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function wrappedConnect(...args) {
    const { host, port } = parseConnectTarget(args);
    const normalizedHost = host === undefined ? "127.0.0.1" : String(host);
    if (Number(port) === 11434 && normalizedHost === "127.0.0.1") {
      if (typeof config.ollamaPort === "number") {
        return originalConnect.apply(this, rewriteConnectArgs(config.ollamaPort, args));
      }
      const refused = Object.assign(new Error("ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" });
      queueMicrotask(() => { this.destroy(refused); });
      return this;
    }
    if (typeof config.sinkPort === "number" && Number(port) === config.sinkPort && normalizedHost === "127.0.0.1") {
      return originalConnect.apply(this, args);
    }
    const blocked = Object.assign(new Error(\`Blocked outbound socket: \${normalizedHost}:\${port}\`), { code: "ECONNREFUSED" });
    queueMicrotask(() => { this.destroy(blocked); });
    return this;
  };
  tls.connect = function blockedTls() {
    throw Object.assign(new Error("Blocked outbound TLS in cliFixture."), { code: "ECONNREFUSED" });
  };
  dgram.createSocket = function blockedDgram() {
    throw Object.assign(new Error("Blocked outbound UDP in cliFixture."), { code: "EACCES" });
  };
}`;
}

/** Builds the preload spawn-argument normalizer helper source. */
function _buildPreloadSpawnNormalizer(): string {
  return `
function normalizeSpawnArgs(rawArgs) {
  const command = rawArgs[0];
  let args = [];
  let options = undefined;
  let restStart = 1;
  if (Array.isArray(rawArgs[1])) {
    args = rawArgs[1].map((item) => String(item));
    restStart = 2;
  }
  if (typeof rawArgs[restStart] === "object" && rawArgs[restStart] !== null && !Array.isArray(rawArgs[restStart])) {
    options = rawArgs[restStart];
    restStart += 1;
  }
  return { command, args, options, tail: rawArgs.slice(restStart) };
}`;
}

/** Builds preload `spawn`/`execFile` recording and forwarding hooks. */
function _buildPreloadSpawnHooks(): string {
  return `
function installSpawnHooks(emit, isNode, childHref) {
  ["spawn", "spawnSync", "execFile", "execFileSync"].forEach((name) => {
    const orig = childProcess[name];
    if (typeof orig !== "function") { return; }
    const forwardCall = (target, receiver, rawArgs) => {
      const { command, args, options, tail } = normalizeSpawnArgs(rawArgs);
      emit({ kind: "spawn", op: name, command: String(command), args, cwd: options?.cwd ? String(options.cwd) : process.cwd() });
      const already = args.some((item) => item.includes("cli-preload.mjs?cfg="));
      const forwarded = isNode(String(command)) && !already ? ["--import", childHref, ...args] : args;
      return options !== undefined ? target.call(receiver, command, forwarded, options, ...tail) : target.call(receiver, command, forwarded, ...tail);
    };
    const wrapped = function wrappedSpawn(...rawArgs) {
      return forwardCall(orig, this, rawArgs);
    };
    if (typeof orig[promisify.custom] === "function") {
      wrapped[promisify.custom] = function wrappedSpawnPromise(...rawArgs) {
        return forwardCall(orig[promisify.custom], this, rawArgs);
      };
    }
    childProcess[name] = wrapped;
  });
}`;
}

/** Builds preload `exec` and `fork` recording and forwarding hooks. */
function _buildPreloadExecAndForkHooks(): string {
  return `
function installExecAndForkHooks(emit, selfExecPath, childHref) {
  ["exec", "execSync"].forEach((name) => {
    const orig = childProcess[name];
    if (typeof orig !== "function") { return; }
    const forwardExec = (target, receiver, command, rest) => {
      const options = typeof rest[0] === "object" && rest[0] !== null ? rest[0] : undefined;
      emit({ kind: "spawn", op: name, command: String(command), args: [], cwd: options?.cwd ? String(options.cwd) : process.cwd() });
      return target.call(receiver, command, ...rest);
    };
    const wrapped = function wrappedExec(command, ...rest) {
      return forwardExec(orig, this, command, rest);
    };
    if (typeof orig[promisify.custom] === "function") {
      wrapped[promisify.custom] = function wrappedExecPromise(command, ...rest) {
        return forwardExec(orig[promisify.custom], this, command, rest);
      };
    }
    childProcess[name] = wrapped;
  });
  const origFork = childProcess.fork;
  childProcess.fork = function wrappedFork(modulePath, ...rest) {
    const args = Array.isArray(rest[0]) ? rest[0].map((item) => String(item)) : [];
    const options = Array.isArray(rest[0]) ? rest[1] : rest[0];
    emit({ kind: "spawn", op: "fork", command: selfExecPath, args: [String(modulePath), ...args], cwd: options?.cwd ? String(options.cwd) : process.cwd() });
    const nextOptions = { ...options, execArgv: ["--import", childHref, ...(options?.execArgv ?? [])] };
    return origFork.call(this, modulePath, args, nextOptions);
  };
}`;
}

/** Composes the preload process-spawn recording and child-forwarding source. */
function _buildPreloadProcessSource(): string {
  return `${_buildPreloadSpawnNormalizer()}
${_buildPreloadSpawnHooks()}
${_buildPreloadExecAndForkHooks()}
function installProcessHooks(emit, rawRealpathSync, selfExecPath, childHref) {
  const isNode = (cmd) => {
    if (typeof cmd !== "string" || cmd === "") { return false; }
    try { return rawRealpathSync(cmd) === selfExecPath; } catch { return false; }
  };
  installSpawnHooks(emit, isNode, childHref);
  installExecAndForkHooks(emit, selfExecPath, childHref);
}`;
}

/** Builds child fs hook simulating an unreadable extension on reload. */
function _buildPreloadExtensionReloadHook(): string {
  return `
function installExtensionReloadHook(config, rawExistsSync) {
  if (config.role !== "child" || typeof config.failMagpieReloadMarkerPath !== "string") {
    return;
  }
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function wrappedReadFileSync(filePath, ...rest) {
    const asString = typeof filePath === "string" ? filePath : filePath instanceof URL ? filePath.pathname : "";
    if (asString.replace(/\\\\/g, "/").endsWith("/extensions/magpieModelLock.ts") && rawExistsSync(config.failMagpieReloadMarkerPath)) {
      throw Object.assign(new Error("EACCES: permission denied reading magpieModelLock.ts"), { code: "EACCES" });
    }
    return origReadFileSync.call(this, filePath, ...rest);
  };
}`;
}

/** Builds child fs hook pausing ledger finish read-back for RPC abort tests. */
function _buildPreloadFinalVerifyBarrierHook(): string {
  return `
function installFinalVerifyBarrierHook(config, rawExistsSync, rawReadFileSync, rawWriteFileSync) {
  if (config.role !== "child" || !config.finalVerifyBarrier) {
    return;
  }
  const { enteredPath, releasePath } = config.finalVerifyBarrier;
  let triggered = false;
  const origOpen = fsPromises.open;
  const wrappedOpen = async function wrappedOpen(filePath, flags, ...rest) {
    const asString = typeof filePath === "string" ? filePath : filePath instanceof URL ? filePath.pathname : "";
    const isReadOnly = typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;
    if (!triggered && isReadOnly && asString.replace(/\\\\/g, "/").endsWith("/ledger.jsonl")) {
      try {
        const content = rawReadFileSync(asString, "utf8");
        if (content.includes('"phase":"completion"') && content.includes('"type":"end"')) {
          triggered = true;
          rawWriteFileSync(enteredPath, "ENTERED\\n", "utf8");
          const started = Date.now();
          while (!rawExistsSync(releasePath) && Date.now() - started < 15000) {
            await new Promise((resolveTick) => { setTimeout(resolveTick, 25); });
          }
        }
      } catch {}
    }
    return origOpen.call(this, filePath, flags, ...rest);
  };
  fsPromises.open = wrappedOpen;
  fs.promises.open = wrappedOpen;
}`;
}

/** Builds the preload entry bootstrap that wires configured hooks. */
function _buildPreloadBootstrapSource(): string {
  return `const rawCfg = new URL(import.meta.url).searchParams.get("cfg");
const config = rawCfg ? JSON.parse(Buffer.from(rawCfg, "base64url").toString("utf8")) : undefined;
if (config !== undefined && typeof config.logPath === "string") {
  const rawOpenSync = fs.openSync.bind(fs);
  const rawWriteSync = fs.writeSync.bind(fs);
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const rawExistsSync = fs.existsSync.bind(fs);
  const rawReadFileSync = fs.readFileSync.bind(fs);
  const rawWriteFileSync = fs.writeFileSync.bind(fs);
  const selfExecPath = rawRealpathSync(process.execPath);
  const logFd = rawOpenSync(resolve(config.logPath), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
  const childUrl = new URL(String(config.preloadHref));
  childUrl.searchParams.set("cfg", Buffer.from(JSON.stringify({ ...config, role: "child" }), "utf8").toString("base64url"));
  const emit = (record) => {
    try { rawWriteSync(logFd, \`\${JSON.stringify({ ...record, role: config.role })}\\n\`); } catch {}
  };
  if (config.role === "wrapper") {
    if (config.availableMemoryMode === "undefined") {
      process.availableMemory = () => undefined;
    } else if (typeof config.availableMemoryBytes === "number") {
      const bytes = config.availableMemoryBytes;
      process.availableMemory = () => bytes;
    }
  }
  installExtensionReloadHook(config, rawExistsSync);
  installFinalVerifyBarrierHook(config, rawExistsSync, rawReadFileSync, rawWriteFileSync);
  installProcessHooks(emit, rawRealpathSync, selfExecPath, childUrl.href);
  installNetworkHooks(config);
  syncBuiltinESMExports();
}`;
}

/** Builds the complete ESM preload script written into the disposable root. */
export function buildPreloadScriptSource(): string {
  return `import childProcess from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { resolve } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
${_buildPreloadConnectHelpers()}
${_buildPreloadNetworkHooks()}
${_buildPreloadProcessSource()}
${_buildPreloadExtensionReloadHook()}
${_buildPreloadFinalVerifyBarrierHook()}
${_buildPreloadBootstrapSource()}
`;
}

/** Builds the `--import` URL encoding the preload configuration. */
export function buildPreloadHref(config: Readonly<PreloadConfig>): string {
  const url = new URL(config.preloadHref);
  url.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify(config), "utf8").toString("base64url"),
  );
  return url.href;
}

/** Reads and validates spawn records logged by the preload script. */
export async function readSpawnRecords(
  logPath: string,
): Promise<CliSpawnRecord[]> {
  const raw = await readFile(logPath, "utf8").catch(() => {
    return "";
  });
  return raw
    .split("\n")
    .filter((line) => {
      return line.trim() !== "";
    })
    .flatMap((line) => {
      const parsedJson = parseJsonBody(line);
      if (!parsedJson.ok) {
        return [];
      }
      const parsed = SPAWN_RECORD_SCHEMA.safeParse(parsedJson.value);
      if (!parsed.success) {
        return [];
      }
      const { role, op, command, args, cwd } = parsed.data;
      return [{ role, op, command, args, cwd }];
    });
}
