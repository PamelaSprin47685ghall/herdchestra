import { constants } from "node:fs";
import { mkdir, lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, dirname, basename } from "node:path";

function modeText(mode) {
  return `0${(mode & 0o777).toString(8)}`;
}

function launchContextError(code, message, { cause, ...details } = {}) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  error.code = code;
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

function checkPrivate(info, kind, path) {
  const expectedMode = kind === "directory" ? "0700" : "0600";
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  const validKind = kind === "directory" ? info.isDirectory() : info.isFile();
  const validOwner = (info.mode & 0o077) === 0 && (currentUid === null || info.uid === currentUid);
  if (!validKind || !validOwner) {
    throw launchContextError(
      "UNSAFE_LAUNCH_CONTEXT",
      `Unsafe launch context ${kind} at ${path}: expected ${kind === "directory" ? "a directory" : "a regular file"} ` +
        `with mode ${expectedMode} owned by ${currentUid === null ? "the current user" : `uid ${currentUid}`}; ` +
        `got mode ${modeText(info.mode)}, uid ${info.uid}.`,
      {
        path,
        mode: modeText(info.mode),
        uid: info.uid,
        expected: { kind, mode: expectedMode, uid: currentUid },
      },
    );
  }
}

function validateUrl(url) {
  if (url === undefined || url === null) return null;
  if (typeof url !== "string" || !url.trim()) {
    throw launchContextError("INVALID_LAUNCH_CONTEXT", "Invalid launch context: url must be a non-empty http(s) URL.");
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw launchContextError("INVALID_LAUNCH_CONTEXT", `Invalid launch context: malformed url ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw launchContextError("INVALID_LAUNCH_CONTEXT", `Invalid launch context: unsupported protocol ${parsed.protocol}`);
  }
  return parsed.origin;
}

function validate(port, token, url) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== "string" || !token) {
    throw launchContextError(
      "INVALID_LAUNCH_CONTEXT",
      `Invalid launch context: port must be an integer in 1..65535 and token must be a non-empty string ` +
        `(got port=${JSON.stringify(port)}, token=${typeof token === "string" && token ? "present" : "missing"}).`,
      {
        port,
        expected: "port 1..65535 and non-empty token",
      },
    );
  }
  return validateUrl(url);
}

async function privateDirectory(directory, create = false) {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  checkPrivate(await lstat(directory), "directory", directory);
}

// Delete only expired files belonging to this module. Never read their contents.
export async function pruneLaunchContexts({ directory, maxAgeMs = 600_000, now = Date.now() }) {
  const result = { removed: 0, kept: 0, diagnostics: [] };
  try {
    await privateDirectory(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return result;
    throw launchContextError(
      "UNSAFE_LAUNCH_CONTEXT",
      `Unsafe launch context directory at ${directory}: ${String(error?.message ?? error)}`,
      {
        cause: error,
        path: directory,
        mode: error?.mode,
        uid: error?.uid,
        expected: error?.expected ?? "directory owned by the current user with mode 0700",
      },
    );
  }
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const names = new RegExp(`^(?:${uuid}\\.json|\\.${uuid}\\.json\\.${uuid}\\.claimed)$`, "i");
  for (const name of await readdir(directory)) {
    if (!names.test(name)) continue;
    const path = join(directory, name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || (typeof process.getuid === "function" && info.uid !== process.getuid()) || now - info.mtimeMs <= maxAgeMs) {
        result.kept++;
        continue;
      }
      await unlink(path);
      result.removed++;
    } catch (error) {
      if (error?.code !== "ENOENT") result.diagnostics.push({ path, code: error?.code ?? "cleanup_failed", message: "Could not remove stale launch context" });
    }
  }
  return result;
}

export async function createLaunchContext({ directory, url, port, token }) {
  const normalizedUrl = validate(port, token, url);
  await privateDirectory(directory, true);
  const path = join(directory, `${randomUUID()}.json`);
  let handle;
  try {
    handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
    const payload = normalizedUrl ? { url: normalizedUrl, port, token } : { port, token };
    await handle.writeFile(JSON.stringify(payload), "utf8");
    await handle.close();
    return path;
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw launchContextError(
      "LAUNCH_CONTEXT_CREATE_FAILED",
      `Could not create launch context at ${path}: ${String(error?.message ?? error)}`,
      { cause: error, path },
    );
  }
}

export async function consumeLaunchContext(path) {
  const directory = dirname(path);
  let claimed;
  let handle;
  try {
    await privateDirectory(directory);
    checkPrivate(await lstat(path), "file");
    // Rename is the single-consumer claim; no second process can consume this path.
    claimed = join(directory, `.${basename(path)}.${randomUUID()}.claimed`);
    await rename(path, claimed);
    handle = await open(claimed, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    checkPrivate(await handle.stat(), "file");
    const content = await handle.readFile("utf8");
    const data = JSON.parse(content);
    const normalizedUrl = validate(data?.port, data?.token, data?.url);
    return normalizedUrl ? { url: normalizedUrl, port: data.port, token: data.token } : { port: data.port, token: data.token };
  } catch (error) {
    throw launchContextError(
      "LAUNCH_CONTEXT_CONSUME_FAILED",
      `Could not consume launch context at ${path}: ${String(error?.message ?? error)}`,
      { cause: error, path },
    );
  } finally {
    await handle?.close().catch(() => {});
    if (claimed) await unlink(claimed).catch(() => {});
  }
}

export async function removeLaunchContext(path) {
  await privateDirectory(dirname(path));
  const info = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  checkPrivate(info, "file");
  await unlink(path);
}
