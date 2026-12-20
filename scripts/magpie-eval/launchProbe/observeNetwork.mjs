import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

function isAllowedFakeTarget(fakePort, host, port) {
  if (fakePort === undefined || Number(port) !== fakePort) {
    return false;
  }
  const normalized = host === undefined ? "127.0.0.1" : String(host);
  return normalized === "127.0.0.1" || normalized === "localhost";
}

function isLocalOllamaEndpoint(fakePort, host, port) {
  if (fakePort === undefined || Number(port) !== 11434) {
    return false;
  }
  const normalized = host === undefined ? "localhost" : String(host);
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

function rewriteOllamaUrl(fakePort, rawUrl) {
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
}

function parseConnectTarget(args) {
  const first = args[0];
  if (typeof first === "number" || typeof first === "string") {
    if (!Number.isNaN(Number(first))) {
      return {
        port: Number(first),
        host: typeof args[1] === "string" ? args[1] : "127.0.0.1",
      };
    }
    return { host: first, port: undefined };
  }
  if (Array.isArray(first) && typeof first[0] === "object") {
    return { host: first[0]?.host ?? first[0]?.path, port: first[0]?.port };
  }
  if (typeof first === "object" && first !== null) {
    return { host: first.host ?? first.path, port: first.port };
  }
  return { host: undefined, port: undefined };
}

function rewriteConnectArgs(fakePort, args) {
  const first = args[0];
  if (typeof first === "number" || typeof first === "string") {
    if (typeof args[1] === "string") {
      return [fakePort, "127.0.0.1", ...args.slice(2)];
    }
    return [fakePort, "127.0.0.1", ...args.slice(1)];
  }
  if (Array.isArray(first) && typeof first[0] === "object") {
    const updatedOptions = {
      ...first[0],
      host: "127.0.0.1",
      port: fakePort,
      family: 4,
    };
    delete updatedOptions.lookup;
    const copied = [updatedOptions, first[1]];
    Object.getOwnPropertySymbols(first).forEach((symbolKey) => {
      copied[symbolKey] = first[symbolKey];
    });
    return [copied, ...args.slice(1)];
  }
  if (typeof first === "object" && first !== null) {
    const updatedOptions = {
      ...first,
      host: "127.0.0.1",
      port: fakePort,
      family: 4,
    };
    delete updatedOptions.lookup;
    return [updatedOptions, ...args.slice(1)];
  }
  return args;
}

function wrapFetch(emit, fakePort) {
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch !== "function") {
    return;
  }
  globalThis.fetch = async function wrappedFetch(input, init) {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const rewritten = rewriteOllamaUrl(fakePort, rawUrl);
    if (rewritten !== undefined) {
      emit({
        kind: "connection",
        op: "fetch",
        url: rawUrl,
        target: `127.0.0.1:${fakePort}`,
        blocked: false,
        redirectedToFake: true,
      });
      const updatedInput =
        typeof input === "string" || input instanceof URL
          ? rewritten
          : new Request(rewritten, input);
      return originalFetch.call(globalThis, updatedInput, init);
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

function wrapSocketConnect(emit, fakePort) {
  const originalSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function wrappedConnect(...args) {
    const { host, port } = parseConnectTarget(args);
    if (isLocalOllamaEndpoint(fakePort, host, port)) {
      emit({
        kind: "connection",
        op: "net.connect",
        url: `${host ?? ""}:${port ?? ""}`,
        target: `127.0.0.1:${fakePort}`,
        blocked: false,
        redirectedToFake: true,
      });
      return originalSocketConnect.apply(
        this,
        rewriteConnectArgs(fakePort, args),
      );
    }
    const allowed = isAllowedFakeTarget(fakePort, host, port);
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
    return originalSocketConnect.apply(this, args);
  };
}

function parseHttpTarget(input, label) {
  if (typeof input === "string" || input instanceof URL) {
    const parsed = new URL(String(input));
    return {
      host: parsed.hostname,
      port: parsed.port || (label === "https" ? 443 : 80),
    };
  }
  if (typeof input === "object" && input !== null) {
    return {
      host: input.hostname ?? input.host,
      port: input.port || (label === "https" ? 443 : 80),
    };
  }
  return { host: undefined, port: undefined };
}

function rewriteHttpInput(input, fakePort) {
  if (typeof input === "string" || input instanceof URL) {
    const parsed = new URL(String(input));
    parsed.hostname = "127.0.0.1";
    parsed.port = String(fakePort);
    return parsed;
  }
  return {
    ...input,
    hostname: "127.0.0.1",
    host: `127.0.0.1:${fakePort}`,
    port: fakePort,
  };
}

function wrapHttpMethod(moduleRef, label, methodName, emit, fakePort) {
  const original = moduleRef[methodName];
  if (typeof original !== "function") {
    return;
  }
  moduleRef[methodName] = function wrappedHttp(input, ...rest) {
    const { host, port } = parseHttpTarget(input, label);
    if (label === "http" && isLocalOllamaEndpoint(fakePort, host, port)) {
      emit({
        kind: "connection",
        op: `${label}.${methodName}`,
        url: `${label}://${host ?? ""}:${port ?? ""}`,
        target: `127.0.0.1:${fakePort}`,
        blocked: false,
        redirectedToFake: true,
      });
      return original.call(this, rewriteHttpInput(input, fakePort), ...rest);
    }
    const allowed =
      label === "http" && isAllowedFakeTarget(fakePort, host, port);
    if (!allowed) {
      emit({
        kind: "connection",
        op: `${label}.${methodName}`,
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
}

function wrapTlsAndDgram(emit) {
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
  dgram.createSocket = function wrappedDgram() {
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
}

/** Installs network interception hooks redirecting local Ollama to fakePort. */
export function installNetworkHooks({ emit, fakePort }) {
  wrapFetch(emit, fakePort);
  wrapSocketConnect(emit, fakePort);
  ["request", "get"].forEach((methodName) => {
    wrapHttpMethod(http, "http", methodName, emit, fakePort);
    wrapHttpMethod(https, "https", methodName, emit, fakePort);
  });
  wrapTlsAndDgram(emit);
}
