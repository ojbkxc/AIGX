import io
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout, redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import sqlite_reclaim


class SqliteReclaimTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)
        self.db = self.path / "aigx ? test.db"
        self.out = self.path / "compact.db"
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)")
            db.execute("CREATE TABLE ledger (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)")
            db.execute("INSERT INTO ledger VALUES ('charge-1', 12)")
            db.execute("INSERT INTO kv VALUES ('reqlog:1', 'keep log', 10), ('wallet:1', 'keep balance', 12)")
            db.executemany("INSERT INTO kv VALUES (?, ?, 0)", [
                (f"expired:{i:04}", "a" * 4096) for i in range(320)
            ])
            db.commit()
            db.execute("DELETE FROM kv WHERE key LIKE 'expired:%'")
            db.commit()

    def content(self, file):
        with closing(sqlite_reclaim.read_only(file)) as db:
            rows = db.execute("SELECT key, value, updated_at FROM kv ORDER BY key").fetchall()
            ledger = db.execute("SELECT * FROM ledger ORDER BY id").fetchall()
            return (rows, ledger)

    def test_compacts_without_changing_source_or_ledger(self):
        before = self.db.read_bytes()
        expected = self.content(self.db)
        report = sqlite_reclaim.publish_compact_copy(self.db, self.out)
        self.assertEqual(report["status"], "copy_created")
        self.assertGreater(report["saved_bytes_in_copy"], 1_000_000)
        self.assertEqual(self.content(self.out), expected)
        self.assertEqual(self.content(self.db), expected)
        self.assertEqual(self.db.read_bytes(), before)

    def test_preview_is_read_only_and_does_not_emit_values(self):
        before = self.db.read_bytes()
        with redirect_stdout(io.StringIO()) as printed:
            self.assertEqual(sqlite_reclaim.main(["--db", str(self.db)]), 0)
        self.assertIn('"status": "preview"', printed.getvalue())
        self.assertNotIn("keep balance", printed.getvalue())
        self.assertFalse(self.out.exists())
        self.assertEqual(self.db.read_bytes(), before)

    def test_requires_offline_confirmation(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as result:
            sqlite_reclaim.main(["--db", str(self.db), "--output", str(self.out)])
        self.assertEqual(result.exception.code, 2)
        self.assertFalse(self.out.exists())

    def test_refuses_existing_paths_and_database_sidecars(self):
        self.out.write_bytes(b"untouched")
        for target in (self.out, self.db, Path(str(self.db) + "-wal")):
            with self.assertRaisesRegex(ValueError, "new file"):
                sqlite_reclaim.publish_compact_copy(self.db, target)
        self.assertEqual(self.out.read_bytes(), b"untouched")

    def test_low_disk_does_not_leave_partial_output(self):
        with patch.object(sqlite_reclaim.shutil, "disk_usage", return_value=SimpleNamespace(free=0)):
            with self.assertRaisesRegex(ValueError, "free space"):
                sqlite_reclaim.publish_compact_copy(self.db, self.out)
        self.assertFalse(self.out.exists())
        self.assertEqual(list(self.path.glob(".aigx-compact-*")), [])

    def test_change_during_copy_does_not_publish_outdated_snapshot(self):
        real_count = sqlite_reclaim.kv_count
        calls = 0

        def count_then_change(db):
            nonlocal calls
            calls += 1
            rows = real_count(db)
            if calls == 2:
                with closing(sqlite3.connect(self.db)) as writer:
                    writer.execute("UPDATE kv SET value = 'new balance' WHERE key = 'wallet:1'")
                    writer.commit()
            return rows

        with patch.object(sqlite_reclaim, "kv_count", side_effect=count_then_change):
            with self.assertRaisesRegex(ValueError, "source changed"):
                sqlite_reclaim.publish_compact_copy(self.db, self.out)
        self.assertFalse(self.out.exists())

    def test_unchanged_size_does_not_publish_copy(self):
        sqlite_reclaim.publish_compact_copy(self.db, self.out)
        other = self.path / "another.db"
        result = sqlite_reclaim.publish_compact_copy(self.out, other)
        self.assertEqual(result["status"], "no_savings")
        self.assertFalse(other.exists())


if __name__ == "__main__":
    unittest.main()
