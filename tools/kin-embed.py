#!/usr/bin/env python3
"""kin-embed — prepare and reset a kindex store for local embeddings.

`fetch [MODEL]` primes the Hugging Face cache; `reset DB` backs a store up and
drops the derived vector tables so kindex rebuilds them under a new embedding
identity. No `sqlite3` command line is used: a python environment ships none,
and only a connection with sqlite_vec loaded can drop a vec0 virtual table.
"""

import argparse
import os
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_MODEL = "Qwen/Qwen3-Embedding-0.6B"
RECOMMENDED_BLOCK = """embedding:
  provider: local
  model: Qwen/Qwen3-Embedding-0.6B
  dimensions: 1024
  strategy: single
"""

DERIVED_TABLES = [
    "node_vectors",
    "node_vector_meta",
    "vec_meta",
    "node_vectors_chunks",
    "node_vectors_info",
    "node_vectors_rowids",
    "node_vectors_vector_chunks00",
]

SCAN_LABEL = "live kindex process scan (advisory; the exclusive lock is the real guard)"

# Bounds the wait for the exclusive lock so every path terminates; sqlite3's
# default would block indefinitely.
LOCK_TIMEOUT = 10.0


def fail(message):
    print(f"kin-embed: {message}", file=sys.stderr)
    return 1


def cache_dir():
    root = os.environ.get("HF_HOME") or str(Path.home() / ".cache" / "huggingface")
    return Path(root) / "hub"


def config_path():
    xdg = os.environ.get("XDG_CONFIG_HOME")
    base = Path(xdg) if xdg else Path.home() / ".config"
    return base / "kindex" / "kin.yaml"


def has_embedding_key(text):
    return re.search(r"(?m)^embedding[ \t]*:", text) is not None


def print_recommended_block():
    path = config_path()
    if not path.exists():
        print(f"kin-embed: {path} does not exist. Create it with this block:")
    else:
        try:
            text = path.read_text()
        except OSError as err:
            print(f"kin-embed: cannot read {path} ({err}); recommended config:")
        else:
            if has_embedding_key(text):
                print(f"kin-embed: {path} already has an `embedding:` key; leaving it alone")
                return
            print(f"kin-embed: {path} has no `embedding:` key. Add this block; this tool never edits the file:")
    print()
    print(RECOMMENDED_BLOCK, end="")


def command_fetch(args):
    model = args.model or DEFAULT_MODEL
    target = cache_dir()
    print(f"kin-embed: resolving {model} on the default branch, with no pinned revision")
    from huggingface_hub import snapshot_download

    try:
        snapshot = snapshot_download(repo_id=model)
    except Exception as err:
        return fail(f"failed to download {model} into {target}: {err}")
    print(f"kin-embed: cached at {snapshot}")
    print(f"kin-embed: Hugging Face cache directory: {target}")
    print_recommended_block()
    return 0


def table_names(conn):
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
    return {row[0] for row in rows}


def load_sqlite_vec(conn):
    conn.enable_load_extension(True)
    try:
        import sqlite_vec

        sqlite_vec.load(conn)
    except Exception as err:
        raise RuntimeError(f"cannot load the sqlite_vec extension: {err}") from err


def fingerprint(conn, tables):
    if "vec_meta" not in tables:
        return "none (no vec_meta table)"
    try:
        rows = conn.execute("SELECT key, value FROM vec_meta ORDER BY key").fetchall()
    except sqlite3.Error as err:
        return f"unreadable ({err})"
    if not rows:
        return "none (vec_meta is empty)"
    return "; ".join(f"{key}={value}" for key, value in rows)


def live_kindex_processes():
    try:
        out = subprocess.run(
            ["ps", "-axo", "pid=,command="],
            capture_output=True,
            text=True,
            check=False,
        ).stdout
    except OSError as err:
        return [f"process scan unavailable: {err}"]
    self_pid = str(os.getpid())
    found = []
    for line in out.splitlines():
        pid, _, command = line.strip().partition(" ")
        if not command or pid == self_pid:
            continue
        # The real server's argv ends in `.kin-mcp-wrapped`, so the literal
        # name is matched as a substring.
        if "kin-mcp" in command or "kin_embed.py reset" in command:
            found.append(f"pid {pid}: {command.strip()}")
    return found


def data_version(conn):
    # A connection reports a stable number; it bumps as soon as another
    # connection commits, which is how a writer between backup and lock is caught.
    return conn.execute("PRAGMA data_version").fetchone()[0]


def is_sqlite(path):
    try:
        head = path.open("rb").read(16)
    except OSError as err:
        print(f"kin-embed: cannot read {path}: {err}")
        return False
    if head.startswith(b"SQLite format 3\x00") or head == b"\x00" * 16:
        return True
    return False


def command_reset(args):
    path = Path(args.db).expanduser()
    if not path.exists():
        return fail(f"refusing: no such file: {path}")
    if not path.is_file() or not is_sqlite(path):
        return fail(f"refusing: {path} is not a SQLite database")

    # `Connection.backup` deadlocks forever when the source holds a write
    # transaction, so the backup runs before `BEGIN EXCLUSIVE`. `data_version`
    # closes the window: it is read before the backup and again under the lock,
    # and a writer that committed in between makes the run refuse rather than
    # destroy that writer's work.
    conn = sqlite3.connect(str(path), isolation_level=None, timeout=LOCK_TIMEOUT)
    try:
        try:
            tables = table_names(conn)
        except sqlite3.DatabaseError as err:
            return fail(f"refusing: {path} is not a SQLite store ({err})")
        if "nodes" not in tables:
            return fail(f"refusing: {path} has no `nodes` table; not a kindex store")

        live = live_kindex_processes()
        if live:
            print(f"kin-embed: refusing; {SCAN_LABEL}:")
            for entry in live:
                print(f"  {entry}")
            print("kin-embed: stop the kindex server, the daemon and agent sessions, then run again")
            return 1

        print(f"kin-embed: stored fingerprint: {fingerprint(conn, tables)}")

        version_before = data_version(conn)

        backup = path.with_name(f"{path.name}.pre-local-embed-{time.strftime('%Y%m%dT%H%M%S')}")
        if backup.exists():
            return fail(f"refusing: backup path already exists: {backup}")
        backup_created = False
        try:
            with sqlite3.connect(str(backup)) as dest:
                conn.backup(dest)
                backup_created = True
        except sqlite3.Error as err:
            if backup_created:
                return fail(
                    f"refusing: backup of {path} to {backup} failed: {err}. "
                    "The backup completed; the file was left in place."
                )
            if backup.exists():
                backup.unlink()
            return fail(
                f"refusing: backup of {path} to {backup} failed: {err}. "
                "The partial backup file was removed."
            )
        print(f"kin-embed: backup written: {backup}")

        try:
            conn.execute("BEGIN EXCLUSIVE")
        except sqlite3.Error as err:
            return fail(
                f"refusing: another connection holds {path} ({err}). "
                f"Nothing was dropped; the backup is at {backup}. "
                "Stop kindex, then run again."
            )

        if data_version(conn) != version_before:
            conn.rollback()
            return fail(
                f"refusing: a writer committed to {path} after the backup was taken. "
                f"Nothing was dropped; the backup is at {backup}. "
                "Stop kindex, then run again."
            )

        # Re-read the schema under the exclusive lock so a concurrent
        # CREATE TABLE between the initial scan and the lock cannot leave
        # a derived vector table undropped.
        tables = table_names(conn)
        derived = [name for name in DERIVED_TABLES if name in tables]
        if not derived:
            print(f"kin-embed: {path} has none of the vector tables; nothing to drop")
            return 0
        try:
            load_sqlite_vec(conn)
        except RuntimeError as err:
            return fail(
                f"refusing: {err}; no vector table was dropped; "
                f"the backup is at {backup}"
            )
        for name in derived:
            conn.execute(f"DROP TABLE IF EXISTS {name}")
            print(f"kin-embed: dropped {name}")
        conn.commit()
        print(f"kin-embed: kept nodes, edges and embedding_checkpoints in {path}")
        return 0
    finally:
        conn.close()


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="kin-embed",
        description="Prepare a kindex store for local embeddings.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    fetch = sub.add_parser("fetch", help="download an embedding model into the Hugging Face cache")
    fetch.add_argument("model", nargs="?", default=None, help=f"default {DEFAULT_MODEL}")
    fetch.set_defaults(func=command_fetch)

    reset = sub.add_parser("reset", help="back up a store and drop its derived vector tables")
    reset.add_argument("db", help="path to the kindex SQLite database")
    reset.set_defaults(func=command_reset)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
