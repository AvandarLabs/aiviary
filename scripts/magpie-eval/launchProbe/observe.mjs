import childProcess from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename, resolve } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const rawCfg = new URL(import.meta.url).searchParams.get("cfg");
const cfg = rawCfg
  ? JSON.parse(Buffer.from(rawCfg, "base64url").toString("utf8"))
  : undefined;

if (cfg !== undefined && typeof cfg.logPath === "string") {
  const rawOpenSync = fs.openSync.bind(fs);
  const rawWriteSync = fs.writeSync.bind(fs);
  const rawRealpathSync = fs.realpathSync.bind(fs);
  const selfExecPath = rawRealpathSync(process.execPath);
  const logPathResolved = resolve(cfg.logPath);
  const logFd = rawOpenSync(
    logPathResolved,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT,
    0o600,
  );
  const watchPrefixes = Array.isArray(cfg.watchPrefixes)
    ? cfg.watchPrefixes.map((prefix) => {
        return String(prefix);
      })
    : [];
  const fakePort = typeof cfg.fakePort === "number" ? cfg.fakePort : undefined;

  const childUrl = new URL(String(cfg.observeHref));
  childUrl.searchParams.set(
    "cfg",
    Buffer.from(JSON.stringify({ ...cfg, role: "child" }), "utf8").toString(
      "base64url",
    ),
  );
  const childObserveHref = childUrl.href;

  const emit = (record) => {
    try {
      const line = `${JSON.stringify({ ...record, pid: process.pid, role: cfg.role })}\n`;
      rawWriteSync(logFd, line);
    } catch {
      // Never disturb the observed process if the log sink is closed.
    }
  };

  const toResolvedPath = (value) => {
    if (typeof value === "number" || value === undefined || value === null) {
      return undefined;
    }
    try {
      if (value instanceof URL) {
        return resolve(fileURLToPath(value));
      }
      if (Buffer.isBuffer(value)) {
        return resolve(value.toString("utf8"));
      }
      if (typeof value === "string" && value !== "") {
        return resolve(value);
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const shouldRecordPath = (targetPath) => {
    if (targetPath === logPathResolved) {
      return false;
    }
    if (watchPrefixes.length === 0) {
      return true;
    }
    return watchPrefixes.some((prefix) => {
      return targetPath === prefix || targetPath.startsWith(`${prefix}/`);
    });
  };

  const classifyOpen = (flags, targetPath) => {
    let isWrite = false;
    let isLock = basename(targetPath).endsWith(".lock");
    if (typeof flags === "string") {
      isWrite = /[wa+]/.test(flags);
      if (flags.includes("x")) {
        isLock = true;
      }
    } else if (typeof flags === "number") {
      const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_EXCL } =
        fs.constants;
      isWrite =
        (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0;
      if ((flags & O_EXCL) !== 0) {
        isLock = true;
      }
    }
    return { kind: isWrite ? "write" : "read", isLock };
  };

  const recordFs = (kind, op, rawTarget, flags) => {
    const targetPath = toResolvedPath(rawTarget);
    if (targetPath === undefined || !shouldRecordPath(targetPath)) {
      return;
    }
    if (op === "open" || op === "openSync") {
      const classified = classifyOpen(flags, targetPath);
      emit({
        kind: classified.kind,
        op,
        path: targetPath,
        isLock: classified.isLock,
      });
      return;
    }
    emit({
      kind,
      op,
      path: targetPath,
      isLock: basename(targetPath).endsWith(".lock"),
    });
  };

  const wrapFsMethod = (target, name, kind, secondArgIsPath = false) => {
    const original = target[name];
    if (typeof original !== "function") {
      return;
    }
    target[name] = function wrappedFs(...args) {
      recordFs(kind, name, args[0], args[1]);
      if (secondArgIsPath) {
        recordFs(kind, name, args[1], undefined);
      }
      return original.apply(this, args);
    };
  };

  const readOps = [
    "readFile",
    "readFileSync",
    "open",
    "openSync",
    "createReadStream",
    "readdir",
    "readdirSync",
    "opendir",
    "opendirSync",
    "stat",
    "statSync",
    "lstat",
    "lstatSync",
    "access",
    "accessSync",
    "existsSync",
    "realpath",
    "realpathSync",
    "readlink",
    "readlinkSync",
  ];
  const writeOps = [
    "writeFile",
    "writeFileSync",
    "appendFile",
    "appendFileSync",
    "createWriteStream",
    "mkdir",
    "mkdirSync",
    "rm",
    "rmSync",
    "rmdir",
    "rmdirSync",
    "unlink",
    "unlinkSync",
    "chmod",
    "chmodSync",
    "truncate",
    "truncateSync",
  ];
  const dualPathWriteOps = [
    "rename",
    "renameSync",
    "copyFile",
    "copyFileSync",
    "symlink",
    "symlinkSync",
    "link",
    "linkSync",
  ];

  readOps.forEach((name) => {
    wrapFsMethod(fs, name, "read");
    wrapFsMethod(fsPromises, name, "read");
    if (fs.promises !== undefined && fs.promises !== fsPromises) {
      wrapFsMethod(fs.promises, name, "read");
    }
  });
  writeOps.forEach((name) => {
    wrapFsMethod(fs, name, "write");
    wrapFsMethod(fsPromises, name, "write");
    if (fs.promises !== undefined && fs.promises !== fsPromises) {
      wrapFsMethod(fs.promises, name, "write");
    }
  });
  dualPathWriteOps.forEach((name) => {
    wrapFsMethod(fs, name, "write", true);
    wrapFsMethod(fsPromises, name, "write", true);
    if (fs.promises !== undefined && fs.promises !== fsPromises) {
      wrapFsMethod(fs.promises, name, "write", true);
    }
  });

  const snapshotEnv = (envObj) => {
    const source = envObj ?? process.env;
    const out = {};
    Object.entries(source).forEach(([key, value]) => {
      if (value !== undefined) {
        out[key] = String(value);
      }
    });
    return out;
  };

  const isNodeBinary = (command) => {
    if (typeof command !== "string" || command === "") {
      return false;
    }
    try {
      return rawRealpathSync(command) === selfExecPath;
    } catch {
      return false;
    }
  };

  const normalizeSpawnCall = (rawArgs) => {
    const command = rawArgs[0];
    let args = [];
    let options = undefined;
    let restStart = 1;
    if (Array.isArray(rawArgs[1])) {
      args = rawArgs[1].map((item) => {
        return String(item);
      });
      restStart = 2;
    }
    if (
      typeof rawArgs[restStart] === "object" &&
      rawArgs[restStart] !== null &&
      !Array.isArray(rawArgs[restStart])
    ) {
      options = rawArgs[restStart];
      restStart += 1;
    }
    return { command, args, options, tail: rawArgs.slice(restStart) };
  };

  const injectIntoNodeArgs = (command, args) => {
    if (!isNodeBinary(command)) {
      return args;
    }
    const alreadyInjected = args.some((item) => {
      return item.includes("observe.mjs?cfg=");
    });
    if (alreadyInjected) {
      return args;
    }
    return ["--import", childObserveHref, ...args];
  };

  ["spawn", "spawnSync", "execFile", "execFileSync"].forEach((name) => {
    const original = childProcess[name];
    if (typeof original !== "function") {
      return;
    }
    childProcess[name] = function wrappedSpawn(...rawArgs) {
      const { command, args, options, tail } = normalizeSpawnCall(rawArgs);
      emit({
        kind: "spawn",
        op: name,
        command: String(command),
        args,
        cwd:
          options !== undefined && options.cwd !== undefined
            ? String(options.cwd)
            : process.cwd(),
        env: snapshotEnv(options?.env),
      });
      const forwardedArgs = injectIntoNodeArgs(String(command), args);
      if (options !== undefined) {
        return original.call(this, command, forwardedArgs, options, ...tail);
      }
      return original.call(this, command, forwardedArgs, ...tail);
    };
  });

  ["exec", "execSync"].forEach((name) => {
    const original = childProcess[name];
    if (typeof original !== "function") {
      return;
    }
    childProcess[name] = function wrappedExec(command, ...rest) {
      const options =
        typeof rest[0] === "object" && rest[0] !== null ? rest[0] : undefined;
      emit({
        kind: "spawn",
        op: name,
        command: String(command),
        args: [],
        cwd: options?.cwd ? String(options.cwd) : process.cwd(),
        env: snapshotEnv(options?.env),
      });
      return original.call(this, command, ...rest);
    };
  });

  const origFork = childProcess.fork;
  childProcess.fork = function wrappedFork(modulePath, ...rest) {
    let args = [];
    let options = undefined;
    if (Array.isArray(rest[0])) {
      args = rest[0].map((item) => {
        return String(item);
      });
      options = rest[1];
    } else {
      options = rest[0];
    }
    emit({
      kind: "spawn",
      op: "fork",
      command: selfExecPath,
      args: [String(modulePath), ...args],
      cwd: options?.cwd ? String(options.cwd) : process.cwd(),
      env: snapshotEnv(options?.env),
    });
    const nextOptions = {
      ...options,
      execArgv: ["--import", childObserveHref, ...(options?.execArgv ?? [])],
    };
    return origFork.call(this, modulePath, args, nextOptions);
  };

  const isAllowedFakeTarget = (host, port) => {
    if (fakePort === undefined || Number(port) !== fakePort) {
      return false;
    }
    const normalized = host === undefined ? "127.0.0.1" : String(host);
    return normalized === "127.0.0.1" || normalized === "localhost";
  };

  const rewriteOllamaUrl = (rawUrl) => {
    if (fakePort === undefined) {
      return undefined;
    }
    try {
      const parsed = new URL(rawUrl);
      const isLocalOllama =
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
        parsed.port === "11434";
      if (!isLocalOllama) {
        return undefined;
      }
      parsed.hostname = "127.0.0.1";
      parsed.port = String(fakePort);
      return parsed.toString();
    } catch {
      return undefined;
    }
  };

  const origFetch = globalThis.fetch;
  if (typeof origFetch === "function") {
    globalThis.fetch = async function wrappedFetch(input, init) {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const rewritten = rewriteOllamaUrl(rawUrl);
      if (rewritten !== undefined) {
        emit({
          kind: "connection",
          op: "fetch",
          url: rawUrl,
          target: `127.0.0.1:${fakePort}`,
          blocked: false,
          redirectedToFake: true,
        });
        const nextInput =
          typeof input === "string" || input instanceof URL
            ? rewritten
            : new Request(rewritten, input);
        return origFetch.call(globalThis, nextInput, init);
      }
      emit({
        kind: "connection",
        op: "fetch",
        url: rawUrl,
        target: rawUrl,
        blocked: true,
        redirectedToFake: false,
      });
      throw new TypeError(`Blocked outbound fetch in probe: ${rawUrl}`);
    };
  }

  const isLocalOllamaEndpoint = (host, port) => {
    if (fakePort === undefined || Number(port) !== 11434) {
      return false;
    }
    const normalized = host === undefined ? "localhost" : String(host);
    return (
      normalized === "localhost" ||
      normalized === "127.0.0.1" ||
      normalized === "::1"
    );
  };

  const rewriteConnectArgs = (args) => {
    const first = args[0];
    if (typeof first === "number" || typeof first === "string") {
      if (typeof args[1] === "string") {
        return [fakePort, "127.0.0.1", ...args.slice(2)];
      }
      return [fakePort, "127.0.0.1", ...args.slice(1)];
    }
    if (Array.isArray(first) && typeof first[0] === "object") {
      const nextOpts = {
        ...first[0],
        host: "127.0.0.1",
        port: fakePort,
        family: 4,
      };
      delete nextOpts.lookup;
      const copied = [nextOpts, first[1]];
      Object.getOwnPropertySymbols(first).forEach((sym) => {
        copied[sym] = first[sym];
      });
      return [copied, ...args.slice(1)];
    }
    if (typeof first === "object" && first !== null) {
      const nextOpts = {
        ...first,
        host: "127.0.0.1",
        port: fakePort,
        family: 4,
      };
      delete nextOpts.lookup;
      return [nextOpts, ...args.slice(1)];
    }
    return args;
  };

  const origSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function wrappedConnect(...args) {
    let host;
    let port;
    const first = args[0];
    if (typeof first === "number" || typeof first === "string") {
      if (!Number.isNaN(Number(first))) {
        port = Number(first);
        host = typeof args[1] === "string" ? args[1] : "127.0.0.1";
      } else {
        host = first;
      }
    } else if (Array.isArray(first) && typeof first[0] === "object") {
      host = first[0]?.host ?? first[0]?.path;
      port = first[0]?.port;
    } else if (typeof first === "object" && first !== null) {
      host = first.host ?? first.path;
      port = first.port;
    }
    if (isLocalOllamaEndpoint(host, port)) {
      emit({
        kind: "connection",
        op: "net.connect",
        url: `${host ?? ""}:${port ?? ""}`,
        target: `127.0.0.1:${fakePort}`,
        blocked: false,
        redirectedToFake: true,
      });
      return origSocketConnect.apply(this, rewriteConnectArgs(args));
    }
    const allowed = isAllowedFakeTarget(host, port);
    emit({
      kind: "connection",
      op: "net.connect",
      url: `${host ?? ""}:${port ?? ""}`,
      target: `${host ?? ""}:${port ?? ""}`,
      blocked: !allowed,
      redirectedToFake: false,
    });
    if (!allowed) {
      const error = Object.assign(
        new Error(`Blocked outbound socket in probe: ${host}:${port}`),
        { code: "ECONNREFUSED" },
      );
      queueMicrotask(() => {
        this.destroy(error);
      });
      return this;
    }
    return origSocketConnect.apply(this, args);
  };

  const origTlsConnect = tls.connect;
  tls.connect = function wrappedTls(...args) {
    const first = args[0];
    const target =
      typeof first === "object" && first !== null
        ? `${first.host ?? ""}:${first.port ?? ""}`
        : String(first);
    emit({
      kind: "connection",
      op: "tls.connect",
      url: target,
      target,
      blocked: true,
      redirectedToFake: false,
    });
    throw Object.assign(new Error(`Blocked outbound TLS in probe: ${target}`), {
      code: "ECONNREFUSED",
    });
  };
  void origTlsConnect;

  const blockHttp = (mod, label) => {
    ["request", "get"].forEach((name) => {
      const original = mod[name];
      if (typeof original !== "function") {
        return;
      }
      mod[name] = function wrappedHttp(input, ...rest) {
        let host;
        let port;
        if (typeof input === "string" || input instanceof URL) {
          const parsed = new URL(String(input));
          host = parsed.hostname;
          port = parsed.port || (label === "https" ? 443 : 80);
        } else if (typeof input === "object" && input !== null) {
          host = input.hostname ?? input.host;
          port = input.port || (label === "https" ? 443 : 80);
        }
        if (label === "http" && isLocalOllamaEndpoint(host, port)) {
          emit({
            kind: "connection",
            op: `${label}.${name}`,
            url: `${label}://${host ?? ""}:${port ?? ""}`,
            target: `127.0.0.1:${fakePort}`,
            blocked: false,
            redirectedToFake: true,
          });
          if (typeof input === "string" || input instanceof URL) {
            const parsed = new URL(String(input));
            parsed.hostname = "127.0.0.1";
            parsed.port = String(fakePort);
            return original.call(this, parsed, ...rest);
          }
          return original.call(
            this,
            {
              ...input,
              hostname: "127.0.0.1",
              host: `127.0.0.1:${fakePort}`,
              port: fakePort,
            },
            ...rest,
          );
        }
        const allowed = label === "http" && isAllowedFakeTarget(host, port);
        if (!allowed) {
          emit({
            kind: "connection",
            op: `${label}.${name}`,
            url: `${label}://${host ?? ""}:${port ?? ""}`,
            target: `${host ?? ""}:${port ?? ""}`,
            blocked: true,
            redirectedToFake: false,
          });
          throw Object.assign(
            new Error(`Blocked outbound ${label} request: ${host}:${port}`),
            { code: "ECONNREFUSED" },
          );
        }
        return original.call(this, input, ...rest);
      };
    });
  };
  blockHttp(http, "http");
  blockHttp(https, "https");

  const origDgram = dgram.createSocket;
  dgram.createSocket = function wrappedDgram(...args) {
    emit({
      kind: "connection",
      op: "dgram.createSocket",
      url: "udp://blocked",
      target: "udp://blocked",
      blocked: true,
      redirectedToFake: false,
    });
    throw Object.assign(new Error("Blocked UDP socket in probe."), {
      code: "EACCES",
    });
  };
  void origDgram;

  syncBuiltinESMExports();
  emit({ kind: "ready", argv: process.argv.slice() });
}
