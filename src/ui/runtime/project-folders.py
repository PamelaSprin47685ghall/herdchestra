"""List or create one project directly under the operator's project directory."""
import json
import os
import sys


def folders(root, action, name):
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    # Walk even the configured path without following links. Never create its parents.
    parent, leaf = os.path.split(root)
    current = os.open("/", flags)
    for part in parent.split("/"):
        if part:
            child = os.open(part, flags, dir_fd=current)
            os.close(current)
            current = child
    try:
        base = os.open(leaf, flags, dir_fd=current)
    except FileNotFoundError:
        if action == "folders":
            return {"names": []}
        if action not in ("create", "prepare"):
            raise
        try:
            os.mkdir(leaf, 0o700, dir_fd=current)
        except FileExistsError:
            pass
        base = os.open(leaf, flags, dir_fd=current)

    if action in ("create", "prepare") and not os.access(".", os.W_OK | os.X_OK, dir_fd=base):
        return {"error": "denied"}
    if action == "prepare":
        return {"ready": True}

    if action == "folders":
        names = []
        with os.scandir(base) as entries:
            for index, item in enumerate(entries):
                if index >= 10000:
                    return {"error": "limit"}
                if (not item.name.startswith(".") and item.is_dir(follow_symlinks=False)
                        and os.access(item.name, os.R_OK | os.X_OK, dir_fd=base, follow_symlinks=False)):
                    names.append(item.name)
        return {"names": names}

    if not name or name.startswith(".") or "/" in name or "\\" in name:
        return {"error": "invalid"}
    if action == "create":
        os.mkdir(name, 0o700, dir_fd=base)
    child = os.open(name, flags, dir_fd=base)
    if not os.access(".", os.R_OK | os.X_OK, dir_fd=child):
        return {"error": "denied"}
    project = os.fstat(child)
    return {"directory": f"{project.st_dev}/{project.st_ino}"}


try:
    print(json.dumps(folders(*sys.argv[1:])))
except FileExistsError:
    print(json.dumps({"error": "exists"}))
except PermissionError:
    print(json.dumps({"error": "denied"}))
except OSError:
    print(json.dumps({"error": "unavailable"}))
