import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from sales_pricing_resolution import review_inventory, view_manifest


def sample():
    return {
        "price:AliAS": {"model_name": "AliAS", "input_price": 2},
        "price: alias ": {"model_name": " alias ", "input_price": 4},
        "price:independent": {"model_name": "independent", "input_price": 17},
        "price:other": {"model_name": "other", "input_price": 25},
        "channel:test": {
            "models": ["alias", "independent", "other"],
            "model_mapping": {"alias": "independent"},
            "api_key": "fixture-not-in-output",
        },
        "model_mappings": [{"alias": "alias", "target": "other", "enabled": True}],
    }


class ResolutionManifestTest(unittest.TestCase):
    def inventory(self, records, source="plain_backup"):
        return review_inventory(records, source)

    def manifest(self, inventory):
        return view_manifest(inventory)["manifest_template"]

    def test_selects_only_an_explicit_same_alias_reference(self):
        records = sample()
        before = copy.deepcopy(records)
        inventory = self.inventory(records)
        self.assertEqual([row["alias"] for row in inventory["aliases"]], ["alias"])
        choices = inventory["aliases"][0]
        self.assertEqual(len(choices["exact_alias_record_ids"]), 2)
        self.assertEqual(
            {label["physical_model_name"] for label in choices["exact_alias_record_labels"].values()},
            {"AliAS", " alias "},
        )
        manifest = self.manifest(inventory)
        self.assertEqual(view_manifest(inventory, manifest)["status"], "incomplete_or_invalid_manifest")
        choice = manifest["choices"][0]
        choice.update(decision="select_exact_alias_record", verified=True, exact_alias_record_id="independent")
        self.assertEqual(view_manifest(inventory, manifest)["status"], "incomplete_or_invalid_manifest")
        choice["exact_alias_record_id"] = choices["exact_alias_record_ids"][1]
        result = view_manifest(inventory, manifest)
        self.assertEqual(result["status"], "operator_attested_preview")
        self.assertEqual(result["requested_sale_only_decisions"][0]["alias"], "alias")
        self.assertEqual(result["upstream_policy"], "leave_all_other_sales_names_untouched")
        for flag in ("automatic_amount_selection", "unit_verified_by_tool", "write_authorized"):
            self.assertIs(result[flag], False)
        self.assertEqual(result["writes"], 0)
        self.assertNotIn("fixture-not-in-output", json.dumps(result))
        self.assertNotIn("input_price", json.dumps(result))
        self.assertEqual(records, before)

    def test_stale_after_saved_price_mapping_readiness_or_marker_changes(self):
        saved = sample()
        inventory = self.inventory(saved)
        manifest = self.manifest(inventory)
        manifest["choices"][0].update(decision="hold", verified=True)
        for mutate in (
            lambda row: row["price:independent"].update(input_price=18),
            lambda row: row["model_mappings"][0].update(enabled=False),
            lambda row: row["channel:test"].update(status="disabled"),
            lambda row: row.update(pricing_unit_cny_migrated=True),
        ):
            changed = copy.deepcopy(saved)
            mutate(changed)
            self.assertEqual(view_manifest(self.inventory(changed), manifest)["status"], "stale_manifest")
        self.assertEqual(view_manifest(self.inventory(saved, "cloudsync_snapshot"), manifest)["status"], "stale_manifest")
        saved["channel:test"]["api_key"] = "rotated-irrelevant"
        saved["wallet:any"] = "never-read-for-plan"
        self.assertEqual(self.inventory(saved), inventory)
        self.assertEqual(self.inventory(dict(reversed(list(saved.items())))), inventory)

    def test_missing_duplicate_and_non_boolean_attestations_rejected(self):
        records = sample()
        records["price:SECOND"] = {"model_name": "SECOND", "input_price": 12}
        records["price: second "] = {"model_name": " second ", "input_price": 12}
        inventory = self.inventory(records)
        manifest = self.manifest(inventory)
        self.assertEqual(len(manifest["choices"]), 2)
        first = {"alias": "alias", "decision": "hold", "verified": True, "exact_alias_record_id": None}
        for choices in ([], [first, first], [{**first, "verified": 1}, {**first, "alias": "second"}]):
            manifest["choices"] = choices
            self.assertEqual(view_manifest(inventory, manifest)["status"], "incomplete_or_invalid_manifest")

    def test_missing_and_corrupt_alias_rows_cannot_select_a_price(self):
        records = sample()
        del records["price:AliAS"]
        del records["price: alias "]
        for invalid in ({}, {"price:AliAS": {"model_name": "wrong"}}):
            inventory = self.inventory(records | invalid)
            self.assertEqual(inventory["aliases"][0]["exact_alias_record_ids"], [])
            manifest = self.manifest(inventory)
            manifest["choices"][0].update(decision="manual_sale_review", verified=True)
            self.assertEqual(view_manifest(inventory, manifest)["status"], "operator_attested_preview")

    def test_cli_leaves_backup_unchanged_and_rejects_duplicate_manifest_keys(self):
        cli = str(Path(__file__).with_name("sales_pricing_resolution.py"))
        with tempfile.TemporaryDirectory() as tmp:
            backup = Path(tmp) / "fixture.json"
            records = sample()
            records["pricing_unit_cny_migrated"] = True
            records["price:AliAS"].update(cache_price=None, count_price=0, listed=False,
                                          official_input_price=100, extra_secret="not-a-sale-term")
            backup.write_text(json.dumps({
                "version": 1, "exported_at": 1, "include_logs": False, "kv": records,
            }), encoding="utf-8")
            expected = backup.read_bytes()

            def call(*args, data=None):
                proc = subprocess.run([sys.executable, cli, str(backup), *args],
                                      input=data, text=True, capture_output=True, check=False)
                return proc.returncode, json.loads(proc.stdout)

            code, report = call()
            self.assertEqual(code, 0)
            code, details = call("--show-price-terms")
            self.assertEqual(code, 0)
            self.assertEqual(details.pop("price_terms_basis"), "stored_values_unit_unverified")
            self.assertFalse(details["unit_verified_by_tool"])
            self.assertFalse(details["write_authorized"])
            self.assertEqual(details["writes"], 0)
            self.assertEqual([row["alias"] for row in details["aliases"]], ["alias"])
            self.assertNotIn("not-a-sale-term", json.dumps(details))
            self.assertNotIn("fixture-not-in-output", json.dumps(details))
            labels = details["aliases"][0]["exact_alias_record_labels"].values()
            terms = {r["physical_model_name"]: r.pop("stored_sale_fields") for r in labels}
            self.assertEqual(terms, {
                "AliAS": {"input_price": 2, "cache_price": None, "count_price": 0, "listed": False},
                " alias ": {"input_price": 4},
            })
            # Removing only the opt-in display data reproduces the entire default report:
            # the fingerprint, candidate IDs and unselected manifest are unchanged.
            self.assertEqual(details, report)
            manifest = report["manifest_template"]
            manifest["choices"][0].update(decision="hold", verified=True)
            self.assertEqual(call("--manifest-stdin", data=json.dumps(manifest))[1]["status"],
                             "operator_attested_preview")
            fail, result = call("--manifest-stdin", data='{"manifest_version":1,"manifest_version":1}')
            self.assertEqual(fail, 2)
            self.assertEqual(result["status"], "invalid_or_unsupported_input")
            self.assertEqual(backup.read_bytes(), expected)
