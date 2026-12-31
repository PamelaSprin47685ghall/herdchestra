"""Recycle session data under the OMP sessions directory, leaving project files in place."""
import contextlib
import ctypes
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import time
import uuid
from pathlib import Path

RETENTION = 30 * 86400 * 1000
STORE = Path(".herd-trash")
PREFIX = os.getcwd() + os.sep
DIR = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW


class Conflict(Exception):
    pass


def require(condition):
    if not condition:
        raise Conflict()


def exists(path):
    return os.path.lexists(path)


@contextlib.contextmanager
def parent(name):
    parts = name.split("/")
    require(1 <= len(parts) <= 2 and all(p not in ("", ".", "..", STORE.name) for p in parts))
    fd = os.open(parts[0] if len(parts) == 2 else ".", DIR)
    try:
        yield fd, parts[-1]
    finally:
        os.close(fd)


def identity(info):
    return [info.st_dev, info.st_ino]


def legal(info):
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1


def header(file):
    for raw in file.read(1024 * 1024).splitlines():
        if len(raw) > 256 * 1024:
            continue
        try:
            entry = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            continue
        if isinstance(entry, dict) and entry.get("type") == "session" and isinstance(entry.get("id"), str):
            return entry
    return {}


def records():
    # Same depth as machine-catalog. Never follow aliases into another bucket.
    buckets = [p.name for p in os.scandir(".") if p.name != STORE.name and p.is_dir(follow_symlinks=False)]
    for bucket in [".", *buckets]:
        fd = os.open(bucket, DIR)
        try:
            for name in os.listdir(fd):
                if not name.endswith(".jsonl"):
                    continue
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode):
                    continue
                with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as file:
                    info = os.fstat(file.fileno())
                    row = header(file)
                    if row:
                        yield str(Path(bucket, name)), (row, info)
        finally:
            os.close(fd)


def family(rows, sid):
    def child(row):
        return row.get("parentSession") and row.get("forkTrigger") != "fork"

    paths = {p for p, (r, _) in rows.items() if r["id"] == sid and not child(r)}
    while True:
        attached = {p for p, (r, _) in rows.items() if child(r) and isinstance(r["parentSession"], str)
                    and r["parentSession"].startswith(PREFIX) and r["parentSession"][len(PREFIX):] in paths}
        if attached <= paths:
            return paths
        paths.update(attached)


def artifacts(paths, rows):
    assets = {}
    for path in sorted(paths):
        row, info = rows[path]
        require(legal(info))
        assets[path] = identity(info)
        with parent(path) as (fd, name):
            stem = name[:-6]
            # OMP's sibling artifact directory is session-specific. Never consume
            # a bucket, the shared blob pool, another transcript or an alias.
            if not stem or stem.startswith(".") or stem == "blobs":
                continue
            try:
                sibling = os.stat(stem, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                sibling = None
            if sibling:
                require(stat.S_ISDIR(sibling.st_mode))
                require(not any(key.startswith(path[:-6] + "/") for key in rows))
                assets[path[:-6]] = identity(sibling)
            cached = {n for n in os.listdir(fd) if n.startswith(".herd-prediction-")}
            if not cached:
                continue
            # Retire only predictions tied to actual message IDs in this file.
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as file:
                require(identity(os.fstat(file.fileno())) == assets[path])
                prefixes = set()
                for line in file:
                    try:
                        entry = json.loads(line)
                    except (ValueError, UnicodeError, RecursionError):
                        continue
                    if isinstance(entry, dict) and entry.get("type") == "message" and isinstance(entry.get("id"), str):
                        key = json.dumps([row["id"], entry["id"]], ensure_ascii=False, separators=(",", ":"))
                        prefixes.add(".herd-prediction-" + hashlib.sha256(key.encode()).hexdigest())
                for cache in cached:
                    if ("." + cache[1:].partition(".")[0]) in prefixes and re.fullmatch(r"\.herd-prediction-[0-9a-f]{64}(?:\.[0-9a-f]{64}(?:\.retry)?)?", cache):
                        check = os.stat(cache, dir_fd=fd, follow_symlinks=False)
                        require(legal(check))
                        assets[str(Path(path).parent / cache)] = identity(check)
    return list(assets.items())


def transfer(folder, manifest, restore, recovering=False):
    # Pin the bucket with a directory fd. RENAME_NOREPLACE also protects a
    # conversation recreated between the restore preflight and the move.
    target = os.open(folder, DIR)
    try:
        for index, (name, expected) in enumerate(manifest["files"]):
            with parent(name) as (fd, leaf):
                src, dst = (fd, leaf), (target, str(index))
                if restore:
                    src, dst = dst, src
                if recovering:
                    try:
                        os.stat(dst[1], dir_fd=dst[0], follow_symlinks=False)
                        try:
                            os.stat(src[1], dir_fd=src[0], follow_symlinks=False)
                        except FileNotFoundError:
                            continue
                        raise Conflict()
                    except FileNotFoundError:
                        pass
                try:
                    info = os.stat(src[1], dir_fd=src[0], follow_symlinks=False)
                except FileNotFoundError:
                    raise Conflict() from None
                # Only the initial take uses the scan's inode. A verified release
                # migration can copy the whole bin to another filesystem.
                if not restore and not recovering:
                    require(identity(info) == expected)
                require(legal(info) or stat.S_ISDIR(info.st_mode))
                libc = ctypes.CDLL(None, use_errno=True)
                move, flag = (libc.renameatx_np, 4) if sys.platform == "darwin" else (libc.renameat2, 1)
                require(move(src[0], os.fsencode(src[1]), dst[0], os.fsencode(dst[1]), flag) == 0)
                os.fsync(fd)
                os.fsync(target)
    finally:
        os.close(target)


def publish(source, target):
    source.rename(target)
    fd = os.open(STORE, DIR)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def retire(folder):
    # The rename commits removal. Interrupted cleanup resumes on startup.
    final = STORE / ("purge-" + uuid.uuid4().hex)
    publish(folder, final)
    shutil.rmtree(final)


def read(folder):
    return json.loads((folder / "manifest").read_bytes())


def recover():
    for folder in STORE.iterdir():
        require(stat.S_ISDIR(folder.lstat().st_mode))
        if folder.name.startswith("purge-"):
            shutil.rmtree(folder)
        elif folder.name.startswith("take-"):
            if (folder / "manifest").exists():
                transfer(folder, read(folder), True, recovering=True)
            retire(folder)
        elif folder.name.startswith("restore-"):
            manifest = read(folder)
            if manifest["item"].get("kind") == "project":
                transfer(folder, manifest, True, recovering=True)
                retire(folder)
                continue
            transfer(folder, manifest, False, recovering=True)
            folder.rename(STORE / folder.name[8:])


def catalog():
    return [read(p)["item"] for p in STORE.iterdir() if re.fullmatch("[a-f0-9]{32}", p.name)]


def project_paths(command, rows):
    ids = {member["id"] for member in command["members"]}
    cwd = command["cwd"]
    roots = {p for p, (row, _) in rows.items()
             if not row.get("parentSession") or row.get("forkTrigger") == "fork"}
    selected = {p for p in roots if rows[p][0].get("cwd") == cwd}
    require({rows[p][0]["id"] for p in selected} == ids)
    require({p for p in roots if rows[p][0]["id"] in ids} == selected)
    require(sorted(PREFIX + p for p in selected) == sorted(command["sources"]))
    paths = set()
    for sid in ids:
        paths.update(family(rows, sid))
    return paths


def recycle(command, now):
    recover()
    action = command["action"]
    items = catalog()
    if action == "list":
        return {"items": items}
    sid = command["id"]
    project = command.get("kind") == "project"
    item = next((i for i in items if i["id"] == sid and (i.get("kind") == "project") == project), None)
    if action == "delete":
        require(not item and isinstance(sid, str) and sid)
        rows = dict(records())
        if project:
            paths = project_paths(command, rows)
        else:
            paths = family(rows, sid)
            require(paths and sorted(PREFIX + p for p in paths if rows[p][0]["id"] == sid) == sorted(command["sources"]))
        files = artifacts(paths, rows)
        token = uuid.uuid4().hex
        item = dict(id=sid, title=command["title"], cwd=command["cwd"], deletedAt=now, expiresAt=now + RETENTION, token=token)
        if project:
            item.update(kind="project", members=command["members"], identity=command["identity"])
            for name, _ in files:
                draft = Path(name) / "draft.txt"
                if Path(name).is_dir() and exists(draft):
                    require(legal(draft.lstat()) and not draft.stat().st_size)
        elif command.get("projectId"):
            item["projectId"] = command["projectId"]
        manifest = {"item": item, "files": files}
        staging = STORE / ("take-" + token)
        staging.mkdir()
        with (staging / "tmp").open("x") as file:
            json.dump(manifest, file)
            file.flush()
            os.fsync(file.fileno())
        (staging / "tmp").rename(staging / "manifest")
        transfer(staging, manifest, False)
        publish(staging, STORE / token)
        return {"item": item}
    require(item and command["token"] == item["token"] and re.fullmatch("[a-f0-9]{32}", item["token"]))
    folder = STORE / item["token"]
    if action == "restore":
        require(now < item["expiresAt"])
        rows = dict(records())
        if project:
            ids = {m["id"] for m in item["members"]}
            require(not any(r["id"] in ids or (r.get("cwd") == item["cwd"]
                            and (not r.get("parentSession") or r.get("forkTrigger") == "fork"))
                            for r, _ in rows.values()))
        else:
            require(not family(rows, sid))
        manifest = read(folder)
        for index, (name, _) in enumerate(manifest["files"]):
            with parent(name):
                require(not exists(name))
            info = (folder / str(index)).lstat()
            require(legal(info) or stat.S_ISDIR(info.st_mode))
        staging = STORE / ("restore-" + folder.name)
        publish(folder, staging)
        transfer(staging, manifest, True)
        retire(staging)
    elif action == "purge" or (action == "expire" and now >= item["expiresAt"]):
        retire(folder)
    else:
        raise Conflict()
    return {}


def execute(command):
    try:
        result = recycle(command, time.time_ns() // 1000000)
        return dict(ok=True, **result)
    except Exception:
        recover()
        return {"ok": False, "code": "trash_conflict"}


if __name__ == "__main__":
    os.umask(0o077)
    root = Path(sys.argv[1])
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(root.is_absolute() and not root.is_symlink())
    os.chdir(root)
    PREFIX = str(root) + os.sep
    STORE.mkdir(mode=0o700, exist_ok=True)
    with contextlib.ExitStack() as stack:
        fd = os.open(STORE, DIR)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077)
        # Separate managers must never recover each other's in-flight moves.
        fcntl.flock(fd, fcntl.LOCK_EX)
        print(json.dumps(execute(json.load(sys.stdin))))
