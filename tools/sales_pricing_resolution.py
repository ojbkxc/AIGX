#!/usr/bin/env python3
"""Build or validate a human-attested, no-write sales price review."""
import argparse
from collections import defaultdict
import hashlib
from pathlib import Path
import re
import sys

from sales_pricing_preflight import (
    MAX_BYTES, PRICE_FIELDS, identity, parse_json, preview, price_terms, read_records, stable,
)

VERSION = 1
SCOPE = "saved_sales_and_mapping_hints_v1"
PRICE_SIGNATURE = ("model_name", "created_at", "updated_at", *PRICE_FIELDS)
REVIEW_REASONS = {
    "conflicting_price_identity",
    "duplicate_price_identity",
    "invalid_price_record",
    "conflicting_model_ratio",
    "invalid_model_ratio",
    "different_upstream_price_candidates",
    "different_upstream_ratio_candidates",
    "upstream_price_without_alias_price",
}
DECISIONS = {"hold", "manual_sale_review", "select_exact_alias_record"}
HEX = re.compile(r"[0-9a-f]{64}")


def subset(row, fields):
    return {field: row[field] for field in fields if field in row} if isinstance(row, dict) else None


def digest(value):
    return hashlib.sha256(stable(value).encode("ascii")).hexdigest()


def preview_fingerprint(records, source):
    """Bind saved catalog evidence, without including unrelated credentials."""
    prices = {}
    channels = {}
    for key, row in records.items():
        if key.startswith("price:"):
            prices[key] = subset(row, PRICE_SIGNATURE)
        elif key.startswith("channel:"):
            channels[key] = subset(row, ("status", "provider", "models", "discovered_models", "model_mapping"))
    mappings = records.get("model_mappings")
    if isinstance(mappings, list):
        mappings = [subset(row, ("alias", "target", "enabled", "provider")) for row in mappings]
    ratios = records.get("ratio_config")
    return digest({
        "version": VERSION,
        "scope": SCOPE,
        "input_format": source,
        "prices": prices,
        "channels": channels,
        "model_ratios": subset(ratios, ("model_ratio",)),
        "legacy_unit_marker": subset(records, ("pricing_unit_cny_migrated",)),
        "global_mapping": {
            "list_present": "model_mappings" in records,
            "list": mappings,
            "legacy_map": records.get("model_custom_map"),
            "legacy_disabled": records.get("model_custom_map_disabled"),
        },
    })


def review_inventory(records, source, *, show_price_terms=False):
    findings = preview(records, source)["findings"]
    reasons = defaultdict(set)
    for reason in REVIEW_REASONS:
        for alias in findings.get(reason, []):
            reasons[alias].add(reason)
    candidates = defaultdict(dict)
    for key, row in records.items():
        if not key.startswith("price:") or not isinstance(row, dict):
            continue
        physical = key.removeprefix("price:")
        alias = identity(physical)
        if (alias not in reasons or "invalid_price_record" in reasons[alias]
                or identity(row.get("model_name")) != alias or price_terms(row) is None):
            continue
        candidate = digest([key, subset(row, PRICE_SIGNATURE)])
        label = {"physical_model_name": physical, "stored_model_name": row["model_name"]}
        if show_price_terms:
            # Keep absent fields absent rather than implying that a default was saved.
            label["stored_sale_fields"] = subset(row, (
                "price_type", "listed", "input_price", "output_price", "cache_price", "count_price",
            ))
        candidates[alias][candidate] = label
    return {
        "manifest_version": VERSION,
        "snapshot_fingerprint": preview_fingerprint(records, source),
        **({"price_terms_basis": "stored_values_unit_unverified"} if show_price_terms else {}),
        "aliases": [
            {
                "alias": alias,
                "reasons": sorted(reasons[alias]),
                "exact_alias_record_ids": sorted(candidates[alias]),
                "exact_alias_record_labels": candidates[alias],
            }
            for alias in sorted(reasons)
        ],
    }


def view_manifest(inventory, manifest=None):
    base = {
        **inventory,
        "scope": SCOPE,
        "writes": 0,
        "write_authorized": False,
        "unit_verified_by_tool": False,
        "automatic_amount_selection": False,
        "upstream_policy": "leave_all_other_sales_names_untouched",
    }
    if manifest is None:
        return {
            **base,
            "status": "awaiting_operator_attestations",
            "manifest_template": {
                "manifest_version": VERSION,
                "snapshot_fingerprint": inventory["snapshot_fingerprint"],
                "choices": [
                    {"alias": row["alias"], "decision": None, "verified": False, "exact_alias_record_id": None}
                    for row in inventory["aliases"]
                ],
            },
        }
    if (not isinstance(manifest, dict) or set(manifest) != {"manifest_version", "snapshot_fingerprint", "choices"}
            or type(manifest["manifest_version"]) is not int or manifest["manifest_version"] != VERSION):
        return {**base, "status": "invalid_manifest"}
    fingerprint = manifest["snapshot_fingerprint"]
    if not isinstance(fingerprint, str) or HEX.fullmatch(fingerprint) is None:
        return {**base, "status": "invalid_manifest"}
    if fingerprint != inventory["snapshot_fingerprint"]:
        return {**base, "status": "stale_manifest"}
    choices = manifest["choices"]
    expected = {row["alias"]: set(row["exact_alias_record_ids"]) for row in inventory["aliases"]}
    invalid = {**base, "status": "incomplete_or_invalid_manifest"}
    if not isinstance(choices, list) or len(choices) != len(expected):
        return invalid
    accepted = {}
    for row in choices:
        if not isinstance(row, dict) or set(row) != {"alias", "decision", "verified", "exact_alias_record_id"}:
            return invalid
        alias, decision, candidate = row["alias"], row["decision"], row["exact_alias_record_id"]
        if (not isinstance(alias, str) or alias not in expected or alias in accepted
                or not isinstance(decision, str) or decision not in DECISIONS or row["verified"] is not True):
            return invalid
        if decision == "select_exact_alias_record":
            if not isinstance(candidate, str) or candidate not in expected[alias]:
                return invalid
        elif candidate is not None:
            return invalid
        accepted[alias] = {"alias": alias, "decision": decision, "exact_alias_record_id": candidate}
    return {
        **base,
        "status": "operator_attested_preview",
        "requested_sale_only_decisions": [accepted[alias] for alias in sorted(accepted)],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("backup", type=Path)
    parser.add_argument("--manifest-stdin", action="store_true", help="validate a manifest read from stdin")
    parser.add_argument("--show-price-terms", action="store_true",
                        help="show stored sale fields for exact candidates only (units unverified)")
    args = parser.parse_args()
    try:
        source, records = read_records(args.backup)
        inventory = review_inventory(records, source, show_price_terms=args.show_price_terms)
        if args.manifest_stdin:
            data = sys.stdin.buffer.read(MAX_BYTES + 1)
            if len(data) > MAX_BYTES:
                raise ValueError("manifest too large")
            manifest = parse_json(data)
            result = view_manifest(inventory, manifest) if manifest is not None else {
                "status": "invalid_manifest", "writes": 0, "write_authorized": False,
            }
        else:
            result = view_manifest(inventory)
    except (OSError, ValueError, RecursionError):
        result = {"status": "invalid_or_unsupported_input", "writes": 0, "write_authorized": False}
    print(stable(result))
    return 0 if result["status"] in {"awaiting_operator_attestations", "operator_attested_preview"} else 2


if __name__ == "__main__":
    raise SystemExit(main())
