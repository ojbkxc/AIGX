import copy
import json
from pathlib import Path
import subprocess
import sys
import unittest

from sales_pricing_rollback_rehearsal import canonical, digest, fixture, rehearse, replay_copy


class SalesRollbackRehearsalTest(unittest.TestCase):
    def test_exact_forward_and_restore_without_mutating_inputs(self):
        before, after, reviewed = fixture()
        old, new = canonical(before), canonical(after)
        result = rehearse(before, after, reviewed)
        self.assertTrue(result["before_matches_backup"])
        self.assertTrue(result["after_matches_reviewed"])
        self.assertTrue(result["rollback_matches_backup"])
        self.assertIs(result["live_restore_verified"], False)
        self.assertIs(result["automatic_amount_selection"], False)
        self.assertEqual(result["writes"], 0)
        self.assertEqual(result["before_fingerprint"], digest(before))
        self.assertEqual(result["after_fingerprint"], digest(after))
        self.assertEqual(canonical(before), old)
        self.assertEqual(canonical(after), new)

    def test_refuses_stale_copy_and_edits_to_other_sales_or_protected_rows(self):
        before, after, reviewed = fixture()
        key = reviewed["key"]
        for name in ("price:upstream-also-sold", "channel:synthetic", "wallet:synthetic", "ratio_config"):
            stale = copy.deepcopy(after)
            stale[name]["synthetic_tamper"] = True
            with self.assertRaisesRegex(ValueError, "stale"):
                replay_copy(stale, after, before, key)
            with self.assertRaisesRegex(ValueError, "protected"):
                rehearse(before, stale, reviewed)
        stale = copy.deepcopy(after)
        stale[key]["input_price"] = 23
        with self.assertRaisesRegex(ValueError, "stale"):
            replay_copy(stale, after, before, key)

    def test_rejects_wrong_unit_unreviewed_price_and_duplicate_sale(self):
        before, after, reviewed = fixture()
        wrong = copy.deepcopy(reviewed)
        wrong["evidence"]["unit"] = "unknown"
        with self.assertRaisesRegex(ValueError, "fixture evidence"):
            rehearse(before, after, wrong)
        wrong = copy.deepcopy(reviewed)
        wrong["after"]["input_price"] = 19
        with self.assertRaisesRegex(ValueError, "exact recorded"):
            rehearse(before, after, wrong)
        duplicate = "price: SALE-ALIAS "
        before[duplicate] = reviewed["before"]
        after[duplicate] = reviewed["before"]
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            rehearse(before, after, reviewed)

    def test_cli_only_runs_the_embedded_fixture(self):
        script = Path(__file__).with_name("sales_pricing_rollback_rehearsal.py")
        allowed = subprocess.run([sys.executable, script], capture_output=True, check=False)
        self.assertEqual(allowed.returncode, 0)
        self.assertTrue(json.loads(allowed.stdout)["rollback_matches_backup"])
        rejected = subprocess.run([sys.executable, script, "not-an-input.json"], capture_output=True, check=False)
        self.assertEqual(rejected.returncode, 2)
        self.assertNotIn(b"not-an-input.json", rejected.stdout)
        self.assertEqual(json.loads(rejected.stdout), {"status": "fixture_only_no_external_input", "writes": 0})
