"""Isolated, bounded project unpacker. Never invoke an archive's own code."""
import hashlib
import json
import shutil
import os
import posixpath
import stat
import sys
import tarfile
import zipfile
from pathlib import Path

LIMIT = 32 * 1024**3
COUNT = 200_000
MAX_INDEX = 32 * 1024**2


class ImportErrorMessage(Exception):
    pass


def check(valid, message="文件格式不正确或路径不安全"):
    if not valid:
        raise ImportErrorMessage(message)


def clean(name):
    check(isinstance(name, str) and len(name.encode()) <= 4096 and "\\" not in name
          and ":" not in name and not name.startswith("/") and not any(ord(c) < 32 for c in name))
    parts = [p for p in name.split("/") if p and p != "."]
    check(".." not in parts and len(parts) <= 96 and all(len(p.encode()) <= 255 for p in parts))
    return "/".join(parts)


def unpack(source, kind, root):
    with (source.parent / "state.json").open() as meta, source.open("rb") as blob:
        for digest in json.load(meta)["hashes"]:
            check(hashlib.sha256(blob.read(4 * 1024**2)).hexdigest() == digest, "文件校验失败")
    seen, links = set(), []
    available = min(LIMIT, shutil.disk_usage(root).free - 128 * 1024**2)
    total = files = 0

    def put(name, size=0, stream=None, mode=0, link=None, hard=False):
        nonlocal total, files
        name = clean(name)
        if not name and stream is None and link is None:
            return
        check(name and name not in seen, "存在空路径或同名文件")
        seen.add(name)
        check(len(seen) <= COUNT, "项目超过 20 万项")
        check(isinstance(size, int) and 0 <= size <= available - total, "解包后超过 32 GiB 或磁盘空间不足")
        total += size
        target = root / name
        if stream is None and link is None:
            target.mkdir(parents=True, exist_ok=True)
            return
        target.parent.mkdir(parents=True, exist_ok=True)
        files += 1
        if link is not None:
            check(not link.startswith("/") and "\\" not in link and ":" not in link and len(link) <= 4096)
            resolved = posixpath.normpath(posixpath.join("" if hard else posixpath.dirname(name), link))
            clean(resolved)
            links.append((target, link, root / resolved, hard))
            return
        with target.open("xb") as out:
            left = size
            while left:
                data = stream.read(min(1024**2, left))
                check(data, "文件内容不完整")
                out.write(data)
                left -= len(data)
        if mode & 0o111:
            target.chmod(0o700)

    if kind == "folder":
        with source.open("rb") as stream:
            length = int(stream.read(8), 16)
            check(0 < length <= MAX_INDEX)
            entries = json.loads(stream.read(length))
            check(isinstance(entries, list) and len(entries) <= COUNT)
            for name, size in entries:
                if size is None:
                    put(name)
                else:
                    put(name, size, stream)
            check(not stream.read(1))
    elif kind == "zip":
        with zipfile.ZipFile(source) as archive:
            check(len(archive.filelist) <= COUNT, "项目超过 20 万项")
            for entry in archive.infolist():
                mode = entry.external_attr >> 16
                if entry.is_dir():
                    put(entry.filename)
                elif stat.S_ISLNK(mode):
                    check(entry.file_size <= 4096)
                    put(entry.filename, link=archive.read(entry).decode())
                else:
                    check(stat.S_IFMT(mode) in (0, stat.S_IFREG))
                    with archive.open(entry) as stream:
                        put(entry.filename, entry.file_size, stream, mode)
    else:
        with tarfile.open(source, "r|*", bufsize=1024*128) as archive:
            for entry in archive:
                if entry.isdir():
                    put(entry.name)
                elif entry.issym() or entry.islnk():
                    put(entry.name, link=entry.linkname, hard=entry.islnk())
                else:
                    check(entry.isfile() and not entry.issparse(), "不支持设备、管道或稀疏文件")
                    with archive.extractfile(entry) as stream:
                        put(entry.name, entry.size, stream, entry.mode)
    check(seen, "不能导入空压缩包")
    # No links exist during extraction. Only link to real in-tree targets.
    for path, _, destination, hard in links:
        check(destination.exists() and (not hard or destination.is_file()), "链接目标不在项目内")
        check(not path.exists())
    for path, link, destination, hard in links:
        if hard:
            os.link(destination, path)
        else:
            path.symlink_to(link)
    top = list(root.iterdir())
    base = root
    if kind != "folder" and len(top) == 1 and top[0].is_dir() and not top[0].is_symlink():
        base = top[0]
    for path, _, _, _ in links:
        check(os.path.commonpath([base, path.resolve(strict=True)]) == str(base), "链接超出项目目录")
    return dict(files=files, bytes=total, base=base.name if base != root else "")


if __name__ == "__main__":
    os.umask(0o077)
    if sys.platform.startswith("linux"):
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (768 * 1024**2,) * 2)
    try:
        print(json.dumps(unpack(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))))
    except ImportErrorMessage as error:
        print(json.dumps({"message": str(error)}))
    except (ValueError, TypeError, OSError, RuntimeError, MemoryError, EOFError, tarfile.TarError, zipfile.BadZipFile):
        print(json.dumps({"message": "项目格式无效、内容损坏或空间不足"}))
