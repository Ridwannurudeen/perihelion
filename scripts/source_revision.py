#!/usr/bin/env python3
"""Resolve a checkout's HEAD revision from its .git directory or worktree pointer."""
from __future__ import annotations

import os
import pathlib
import re
import sys

COMMIT = re.compile(r"^[0-9a-f]{40}$")
DRIVE_PATH = re.compile(r"^[A-Za-z]:[/\\]")


def map_windows_drive(value: str) -> str:
    return "/mnt/" + value[0].lower() + "/" + value[3:].replace("\\", "/")


def to_wsl(value: str) -> str:
    if DRIVE_PATH.match(value) and os.name == "posix":
        return map_windows_drive(value)
    return value.replace("\\", "/")


def read_text(path: pathlib.Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return None


def locate_git_dirs(git_path: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path] | None:
    if git_path.is_file():
        pointer = read_text(git_path)
        if not pointer or not pointer.startswith("gitdir:"):
            return None
        location = to_wsl(pointer[len("gitdir:"):].strip())
        if not location:
            return None
        gitdir = pathlib.Path(location)
        if not gitdir.is_absolute():
            gitdir = (git_path.parent / gitdir).resolve()
    elif git_path.is_dir():
        gitdir = git_path.resolve()
    else:
        return None

    common = gitdir
    common_file = gitdir / "commondir"
    if common_file.exists():
        common_location = read_text(common_file)
        if not common_location:
            return None
        common_location = to_wsl(common_location)
        if not common_location:
            return None
        common_path = pathlib.Path(common_location)
        common = common_path if common_path.is_absolute() else (gitdir / common_path).resolve()
    return gitdir, common


def resolve_revision(git_path: pathlib.Path) -> str | None:
    dirs = locate_git_dirs(git_path)
    if dirs is None:
        return None
    gitdir, common = dirs

    head = read_text(gitdir / "HEAD")
    if not head:
        return None
    if COMMIT.match(head):
        return head
    if not head.startswith("ref:"):
        return None
    ref = head[len("ref:"):].strip()
    if not ref:
        return None

    for base in (gitdir, common):
        value = read_text(base / ref)
        if value and COMMIT.match(value):
            return value

    for base in (gitdir, common):
        packed = read_text(base / "packed-refs")
        if packed is None:
            continue
        for line in packed.splitlines():
            line = line.strip()
            if not line or line.startswith(("#", "^")):
                continue
            parts = line.split()
            if len(parts) == 2 and parts[1] == ref and COMMIT.match(parts[0]):
                return parts[0]
    return None


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        return 2
    revision = resolve_revision(pathlib.Path(argv[1]))
    if revision is None:
        return 1
    print(revision)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
