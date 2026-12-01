#!/usr/bin/env python3
"""Copies a GTNH server instance's pack into a test instance, without its world and per-world data.

  copy-pack.py <source instance> <test instance>

Used by tools/testserver setup where rsync is not available (Windows). Only reads the source.
"""
import fnmatch
import os
import shutil
import sys

# Left out at the top of the instance: the world (and zipped copies of it), logs, backups and caches kept per world.
TOP = ["world*", "logs", "backups", "journeymap", "visualprospecting", "crash-reports", "manager-jvm.conf",
       ".gtnh-version", "usercache.json", "usernamecache.json"]


def skip(rel):
    rel = rel.replace(os.sep, "/")
    if "/" not in rel:
        return any(fnmatch.fnmatch(rel.lower(), p) for p in TOP)
    # The body under test is installed separately; the server's own player data stays behind, and so does its bridge
    # token: the test instance makes its own, so that nothing holding the test token can talk to the live server.
    return (fnmatch.fnmatch(rel, "mods/aiplayer*.jar") or rel == "serverutilities/server"
            or rel == "config/aiplayer/bridge-token.txt")


def main(src, dst):
    for here, dirs, files in os.walk(src):
        rel = os.path.relpath(here, src)
        rel = "" if rel == "." else rel
        dirs[:] = [d for d in dirs if not skip(os.path.join(rel, d))]
        os.makedirs(os.path.join(dst, rel), exist_ok=True)
        for f in files:
            if not skip(os.path.join(rel, f)):
                shutil.copy2(os.path.join(here, f), os.path.join(dst, rel, f))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    main(sys.argv[1], sys.argv[2])
