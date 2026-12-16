"""Synthetic tests only; no files from a live instance."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import financial_backup_preflight as preflight


class FinancialBackupPreflightTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.fixture = Path(self.temp.name) / "private-input-example"

    def inspect(self, content):
        if not isinstance(content, bytes):
            content = json.dumps(content).encode()
        self.fixture.write_bytes(content)
        return preflight.inspect(self.fixture)

    def test_prefixes_match_backend(self):
        root = Path(__file__).resolve().parents[1]
        source = (root / "src/sync/snapshot.rs").read_text(encoding="utf-8")
        matcher = source.split("fn requires_offline_restore", 1)[1].split(".iter()", 1)[0]
        pricing = (root / "src/pricing/mod.rs").read_text(encoding="utf-8")
        selector = pricing.split("fn is_sales_pricing_storage_key", 1)[1].split("}", 1)[0]
        sales_prefixes = set(re.findall(r'starts_with\("([^"]+)"\)', selector))
        exact_constants = re.findall(r"\b[A-Z_]+_KEY\b", selector)
        exact_keys = {re.search(rf'const {constant}: &str = "([^"]+)";', pricing)[1]
                      for constant in exact_constants}
        self.assertEqual(set(re.findall(r'"([^"]+)"', matcher)) | sales_prefixes, set(preflight.FAMILIES))
        self.assertEqual(exact_keys, set(preflight.EXACT_FAMILIES))

    def test_plain_inventory_counts_each_family_but_never_discloses_records(self):
        data = {prefix + "private-alice": {"raw": "credential-secret"} for prefix in preflight.FAMILIES}
        data["channel:private"] = "example"
        data.update({key: "credential-secret" for key in preflight.EXACT_FAMILIES})
        data["ratio_config.not_a_protected_key"] = None
        result = self.inspect({"version": 1, "exported_at": 1, "include_logs": False, "kv": data})
        self.assertEqual(result["status"], "inventory_complete")
        self.assertEqual(result["records"], 15)
        self.assertEqual(result["protected_from_online_restore"], 13)
        self.assertEqual(result["unclassified_for_restore"], 2)
        self.assertEqual(result["protected_families"]["sales_model_prices"], 1)
        self.assertEqual(result["protected_families"]["sales_ratios"], 1)
        self.assertEqual(result["protected_families"]["sales_tool_prices"], 1)
        self.assertEqual(result["protected_families"]["sales_catalog_markers"], 2)
        stdout = subprocess.run(
            [sys.executable, str(Path(preflight.__file__).resolve()), str(self.fixture)],
            capture_output=True, text=True, check=True,
        ).stdout
        self.assertEqual(json.loads(stdout), result)
        for secret in ("private-alice", "credential-secret", "private-input-example", "channel:private"):
            self.assertNotIn(secret, stdout)

    def test_cloudsync_inventory_and_legacy_financial_record(self):
        result = self.inspect({
            "format": "aigx-cloud-sync", "version": 1, "exported_at": 0,
            "entries": {"wallet_event:v1:private": {"updated_at": 0, "value": None}},
        })
        self.assertEqual(result["format"], "cloudsync_snapshot")
        self.assertEqual(result["protected_families"]["wallet_ledger"], 1)
        self.assertEqual(result["unclassified_for_restore"], 0)

    def test_bad_input_never_gets_inventory_status(self):
        cases = (
            (b'{"version":1,"kv":{"private":null,"private":2}}', "invalid_json"),
            (b'{"version":1,"exported_at":0,"include_logs":false,"kv":{"private":1e999}}', "invalid_json"),
            (b'{"version":1,"exported_at":0,"include_logs":false,"kv":{', "invalid_json"),
            ({"version": True, "kv": {}}, "unsupported_version"),
            ({"version": 1, "kv": {}}, "invalid_document"),
            ({"format": "aigx-cloud-sync", "version": 1, "entries": {}, "kv": {}}, "unknown_format"),
            ({"format": "aigx-cloud-sync", "version": 1, "exported_at": 0,
              "entries": {"test": {"updated_at": 0}}}, "invalid_document"),
            ({"version": 1, "exported_at": 0, "include_logs": False,
              "kv": {"é" * 257: False}}, "invalid_document"),
        )
        for data, status in cases:
            with self.subTest(status=status):
                result = self.inspect(data)
                self.assertEqual(result["status"], status)
                self.assertNotIn("records", result)

    def test_unsupported_files_and_size_limit(self):
        self.assertEqual(
            self.inspect(b'{"magic":"AIGXBAK1","version":1}\nciphertext\n')["status"],
            "encrypted_unsupported",
        )
        self.assertEqual(self.inspect(b"SQLite format 3\x00")["status"], "native_backup_unsupported")
        with patch.object(preflight, "MAX_BYTES", 16):
            self.assertEqual(self.inspect(b"x" * 17)["status"], "size_limit")
        self.assertEqual(preflight.inspect(Path(self.temp.name))["status"], "not_regular_file")
        self.assertEqual(preflight.inspect(self.fixture.with_name("missing"))["status"], "file_unreadable")


if __name__ == "__main__":
    unittest.main()
