import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const READ_OPERATIONS = [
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

const WRITE_OPERATIONS = [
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

const DUAL_PATH_WRITE_OPERATIONS = [
  "rename",
  "renameSync",
  "copyFile",
  "copyFileSync",
  "symlink",
  "symlinkSync",
  "link",
  "linkSync",
];

function toResolvedPath(value) {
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
}

function classifyOpenFlags(flags, targetPath) {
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
}

function wrapFsMethod(target, methodName, kind, recordFs, secondArgIsPath) {
  const original = target[methodName];
  if (typeof original !== "function") {
    return;
  }
  target[methodName] = function wrappedFs(...args) {
    recordFs(kind, methodName, args[0], args[1]);
    if (secondArgIsPath) {
      recordFs(kind, methodName, args[1], undefined);
    }
    return original.apply(this, args);
  };
}

function wrapOperationGroup(operations, kind, recordFs, secondArgIsPath) {
  operations.forEach((methodName) => {
    wrapFsMethod(fs, methodName, kind, recordFs, secondArgIsPath);
    wrapFsMethod(fsPromises, methodName, kind, recordFs, secondArgIsPath);
    if (fs.promises !== undefined && fs.promises !== fsPromises) {
      wrapFsMethod(fs.promises, methodName, kind, recordFs, secondArgIsPath);
    }
  });
}

/** Installs filesystem read/write observation hooks on `node:fs` modules. */
export function installFsHooks({ emit, logPathResolved, watchPrefixes }) {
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

  const recordFs = (kind, op, rawTarget, flags) => {
    const targetPath = toResolvedPath(rawTarget);
    if (targetPath === undefined || !shouldRecordPath(targetPath)) {
      return;
    }
    if (op === "open" || op === "openSync") {
      const classified = classifyOpenFlags(flags, targetPath);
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

  wrapOperationGroup(READ_OPERATIONS, "read", recordFs, false);
  wrapOperationGroup(WRITE_OPERATIONS, "write", recordFs, false);
  wrapOperationGroup(DUAL_PATH_WRITE_OPERATIONS, "write", recordFs, true);
}
