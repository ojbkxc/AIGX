import json
from pathlib import Path
import tempfile
import unittest

from sales_pricing_preflight import preview, read_records


def price(name, **terms):
    return {"model_name": name, **terms}


class SalesPricingPreflightTest(unittest.TestCase):
    def test_many_channels_one_price_and_reverse_aliases_stay_independent(self):
        records = {
            f"channel:{i}": {
                "models": ["sale", "economy", "premium"],
                "model_mapping": {"sale": f"upstream-{i}", "economy": "shared", "premium": "shared"},
                "api_key": "sensitive-not-in-report",
            }
            for i in range(5)
        }
        records.update({
            "price:SaLe": price("SaLe", input_price=5),
            "price:economy": price("economy", input_price=1),
            "price:premium": price("premium", input_price=10),
            "price:shared": price("shared", input_price=7),
        })
        result = preview(records, "plain_backup")
        self.assertEqual(result["findings"], {"priced_without_enabled_declaration": ["shared"]})
        self.assertEqual(result["writes"], 0)
        self.assertNotIn("sensitive-not-in-report", json.dumps(result))

    def test_conflicts_status_and_unpriced_never_choose_a_price(self):
        records = {
            "price:Alias": price("Alias", input_price=12),
            "price: alias ": price(" alias ", input_price=2, listed=False),
            "price:up-a": price("up-a", price_type="free"),
            "price:up-b": price("up-b", input_price=4),
            "price:malformed": price("wrong", price_type=[]),
            "ratio_config": {"model_ratio": {"ALIAS": 2, " alias ": 1, "up-a": 1, "up-b": 3}},
            "channel:a": {"models": ["alias", "second", "up-a"], "model_mapping": {"second": "up-a"}},
            "channel:b": {"models": ["alias", "second", "up-b"], "model_mapping": {"second": "up-b"}},
            "channel:c": {"models": ["not-live"], "status": "disabled"},
            "channel:d": {"models": ["alias"], "discovered_models": ["not-published"]},
        }
        before = json.dumps(records)
        result = preview(records, "cloudsync_snapshot")
        self.assertEqual(result["findings"], {
            "conflicting_model_ratio": ["alias"],
            "conflicting_price_identity": ["alias"],
            "declared_without_sales_price": ["second"],
            "different_upstream_price_candidates": ["second"],
            "different_upstream_ratio_candidates": ["second"],
            "duplicate_price_identity": ["alias"],
            "explicit_free": ["up-a"],
            "invalid_price_record": ["malformed"],
            "unlisted": ["alias"],
            "upstream_price_without_alias_price": ["second"],
        })
        self.assertEqual(json.dumps(records), before)
        self.assertEqual(result, preview(dict(reversed(list(records.items()))), "cloudsync_snapshot"))

    def test_input_formats_are_readonly_and_invalid_documents_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.json"
            for document, format_name in (
                ({"version": 1, "exported_at": 1, "include_logs": False, "kv": {"price:X": price("X")}},
                 "plain_backup"),
                ({"version": 1, "exported_at": 1, "format": "aigx-cloud-sync",
                  "entries": {"price:X": {"value": price("X"), "updated_at": 0}}},
                 "cloudsync_snapshot"),
            ):
                path.write_text(json.dumps(document), encoding="utf-8")
                original = path.read_bytes()
                self.assertEqual(read_records(path), (format_name, {"price:X": price("X")}))
                self.assertEqual(path.read_bytes(), original)
            for invalid in ('{"version":1,"version":2}', '{"magic":"AIGXBAK1"}', "[]"):
                path.write_text(invalid, encoding="utf-8")
                with self.assertRaises(ValueError):
                    read_records(path)


if __name__ == "__main__":
    unittest.main()
