"""Offline release-gate fault injection: no GitHub writes, tags, or publishing."""

import hashlib
import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ENTRYPOINT = Path(__file__).with_name("verify-release-assets.py")
SPEC = importlib.util.spec_from_file_location("release_assets", ENTRYPOINT)
assets = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(assets)


class ReleaseAssetsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.version = "1.2.3"
        self.names = assets.expected_assets(self.version)
        self.assertEqual(len(set(self.names)), 15)
        for name in self.names:
            self.path(name).write_bytes(b"asset")
        for name in self.names:
            if name.endswith(".upd"):
                hash_digest = hashlib.sha256(b"asset").hexdigest()
                self.path(f"{name}.sha256").write_text(f"{hash_digest}  {name}\n")

    def path(self, name):
        return self.directory / name

    def verify(self):
        return subprocess.run(
            [sys.executable, str(ENTRYPOINT), str(self.directory), self.version],
            text=True, capture_output=True, check=False,
        )

    def test_complete_release_passes(self):
        self.assertEqual(self.verify().returncode, 0)

    def test_missing_or_empty_asset_blocks_publication(self):
        for mode in ("missing", "empty"):
            with self.subTest(mode=mode):
                file = self.path(f"AIGX-{self.version}-macos-arm64")
                if mode == "missing":
                    file.unlink()
                else:
                    file.write_bytes(b"")
                result = self.verify()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(file.name, result.stderr)

    def test_corrupt_update_blocks_publication(self):
        bundle = self.path(f"AIGX-{self.version}-server-linux-arm64.upd")
        bundle.write_bytes(b"corrupted")
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Checksum mismatch", result.stderr)

    def test_manifest_cannot_substitute_a_different_file(self):
        name = f"AIGX-{self.version}-server-linux-arm64.upd.sha256"
        self.path(name).write_text(f"{'a' * 64}  unrelated.upd\n")
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Invalid checksum manifest", result.stderr)


if __name__ == "__main__":
    unittest.main()

