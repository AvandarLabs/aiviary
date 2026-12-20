import childProcess from "node:child_process";

function snapshotEnv(envObject) {
  const source = envObject ?? process.env;
  const output = {};
  Object.entries(source).forEach(([key, value]) => {
    if (value !== undefined) {
      output[key] = String(value);
    }
  });
  return output;
}

function normalizeSpawnCall(rawArgs) {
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
}

function injectIntoNodeArgs(command, args, isNodeBinary, childObserveHref) {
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
}

function wrapSpawnVariants(emit, isNodeBinary, childObserveHref) {
  ["spawn", "spawnSync", "execFile", "execFileSync"].forEach((methodName) => {
    const original = childProcess[methodName];
    if (typeof original !== "function") {
      return;
    }
    childProcess[methodName] = function wrappedSpawn(...rawArgs) {
      const { command, args, options, tail } = normalizeSpawnCall(rawArgs);
      emit({
        kind: "spawn",
        op: methodName,
        command: String(command),
        args,
        cwd:
          options !== undefined && options.cwd !== undefined
            ? String(options.cwd)
            : process.cwd(),
        env: snapshotEnv(options?.env),
      });
      const forwardedArgs = injectIntoNodeArgs(
        String(command),
        args,
        isNodeBinary,
        childObserveHref,
      );
      if (options !== undefined) {
        return original.call(this, command, forwardedArgs, options, ...tail);
      }
      return original.call(this, command, forwardedArgs, ...tail);
    };
  });
}

function wrapExecVariants(emit) {
  ["exec", "execSync"].forEach((methodName) => {
    const original = childProcess[methodName];
    if (typeof original !== "function") {
      return;
    }
    childProcess[methodName] = function wrappedExec(command, ...rest) {
      const options =
        typeof rest[0] === "object" && rest[0] !== null ? rest[0] : undefined;
      emit({
        kind: "spawn",
        op: methodName,
        command: String(command),
        args: [],
        cwd: options?.cwd ? String(options.cwd) : process.cwd(),
        env: snapshotEnv(options?.env),
      });
      return original.call(this, command, ...rest);
    };
  });
}

function wrapFork(emit, selfExecPath, childObserveHref) {
  const originalFork = childProcess.fork;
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
    const updatedOptions = {
      ...options,
      execArgv: ["--import", childObserveHref, ...(options?.execArgv ?? [])],
    };
    return originalFork.call(this, modulePath, args, updatedOptions);
  };
}

/** Installs child_process spawn/exec/fork hooks to propagate the observer. */
export function installProcessHooks({
  emit,
  rawRealpathSync,
  selfExecPath,
  childObserveHref,
}) {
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
  wrapSpawnVariants(emit, isNodeBinary, childObserveHref);
  wrapExecVariants(emit);
  wrapFork(emit, selfExecPath, childObserveHref);
}
