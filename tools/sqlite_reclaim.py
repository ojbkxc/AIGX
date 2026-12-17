#!/usr/bin/env python3
"""Preview unused SQLite space or create a checked, compact AIGX database copy."""

import argparse
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path


def read_only(path):
    return sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, timeout=0.5)


def validate_schema(db):
    columns = {row[1] for row in db.execute("PRAGMA table_info(kv)")}
    if not {"key", "value", "updated_at"} <= columns:
        raise ValueError("expected an AIGX SQLite KV database")


def kv_count(db):
    validate_schema(db)
    return db.execute("SELECT count(*) FROM kv").fetchone()[0]


def file_bytes(path):
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def inspect(path, db):
    page_bytes = db.execute("PRAGMA page_size").fetchone()[0]
    free_pages = db.execute("PRAGMA freelist_count").fetchone()[0]
    main = path.stat().st_size
    wal = file_bytes(path.with_name(path.name + "-wal"))
    return {
        "main_bytes": main,
        "wal_bytes": wal,
        "total_bytes": main + wal,
        "free_page_bytes": free_pages * page_bytes,
        "journal_mode": db.execute("PRAGMA journal_mode").fetchone()[0],
    }


def publish_compact_copy(source, destination):
    """Create a private copy beside its destination, then publish without overwriting."""
    source = Path(source).resolve(strict=True)
    destination = Path(destination)
    parent = destination.parent.resolve(strict=True)
    destination = parent / destination.name
    source_files = {source.with_name(source.name + suffix) for suffix in ("", "-wal", "-shm", "-journal")}
    if destination in source_files or destination.is_symlink() or destination.exists():
        raise ValueError("output must be a new file, not a database or SQLite sidecar")
    if not parent.is_dir():
        raise ValueError("output parent must be an existing directory")

    with closing(read_only(source)) as db:
        before = inspect(source, db)
        data_version = db.execute("PRAGMA data_version").fetchone()[0]
        count = kv_count(db)
        # Conservative bound for the copy and small filesystem overhead.
        required = before["total_bytes"] + (16 * 1024 * 1024)
        if shutil.disk_usage(parent).free < required:
            raise ValueError("not enough free space to create a safe compact copy")
        fd, filename = tempfile.mkstemp(prefix=".aigx-compact-", suffix=".sqlite", dir=parent)
        os.close(fd)
        temporary = Path(filename)
        try:
            db.execute("VACUUM INTO ?", (str(temporary),))
            with closing(read_only(temporary)) as copy:
                if copy.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                    raise ValueError("compact copy failed SQLite quick_check")
                if kv_count(copy) != count:
                    raise ValueError("compact copy row count differs")
                after = inspect(temporary, copy)
            if db.execute("PRAGMA data_version").fetchone()[0] != data_version:
                raise ValueError("source changed during the copy; stop all writers and retry")
            if after["total_bytes"] >= before["total_bytes"]:
                return {"status": "no_savings", "before": before, "candidate": after}
            with temporary.open("rb") as output:
                os.fsync(output.fileno())
            # Atomic no-clobber publication on the output filesystem. A process
            # creating the destination during the copy cannot lose its file.
            os.link(temporary, destination)
            return {
                "status": "copy_created",
                "before": before,
                "after": after,
                "saved_bytes_in_copy": before["total_bytes"] - after["total_bytes"],
            }
        finally:
            temporary.unlink(missing_ok=True)
            for suffix in ("-journal", "-wal", "-shm"):
                temporary.with_name(temporary.name + suffix).unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, type=Path, help="existing AIGX SQLite KV file")
    parser.add_argument("--output", type=Path, help="new compact copy; omitted means preview only")
    parser.add_argument("--service-stopped", action="store_true", help="confirm all database writers are stopped")
    args = parser.parse_args(argv)
    if args.output is not None and not args.service_stopped:
        parser.error("--output requires --service-stopped; do not use a live database for a replacement copy")
    try:
        source = args.db.resolve(strict=True)
        if not source.is_file():
            raise ValueError("source must be a regular SQLite file")
        if args.output is not None:
            report = publish_compact_copy(source, args.output)
        else:
            with closing(read_only(source)) as db:
                # Validate schema, but never read or emit row values in preview.
                validate_schema(db)
                report = {"status": "preview", **inspect(source, db)}
        print(json.dumps(report, ensure_ascii=False))
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"reclaim failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
