#!/usr/bin/env python3
"""Read-only sales-price migration preview for AIGX v1 JSON backups."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
import math
import os
from pathlib import Path
import stat

from financial_backup_preflight import MAX_BYTES, is_i64, parse_json

PRICE_FIELDS = {
    "input_price": 0,
    "output_price": 0,
    "cache_price": None,
    "count_price": None,
    "price_type": "token",
    "listed": True,
    "official_input_price": None,
    "official_output_price": None,
    "official_cache_price": None,
}
ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def identity(value):
    return value.strip().translate(ASCII_LOWER) if isinstance(value, str) else ""


def stable(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True)


def read_records(path):
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError("not a regular file")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise ValueError("invalid file type or size")
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("file too large")
    document = parse_json(data)
    if not isinstance(document, dict) or not is_i64(document.get("version")) or document["version"] != 1:
        raise ValueError("unsupported structure or version")
    if not is_i64(document.get("exported_at")) or "magic" in document:
        raise ValueError("not a supported plaintext export")
    if document.get("format") == "aigx-cloud-sync" and "kv" not in document:
        source = document.get("entries")
        if not isinstance(source, dict) or any(
            not isinstance(row, dict) or "value" not in row for row in source.values()
        ):
            raise ValueError("invalid snapshot")
        return "cloudsync_snapshot", {key: row["value"] for key, row in source.items()}
    if not {"format", "entries"}.intersection(document) and type(document.get("include_logs")) is bool:
        source = document.get("kv")
        if isinstance(source, dict) and source:
            return "plain_backup", source
    raise ValueError("not a supported plaintext export")


def declared_names(values):
    if not isinstance(values, list):
        return set()
    return {name for value in values if (name := identity(value))}


def price_terms(row):
    terms = tuple(row.get(field, default) for field, default in PRICE_FIELDS.items())
    for (field, default), value in zip(PRICE_FIELDS.items(), terms):
        if field == "listed":
            valid = type(value) is bool
        elif field == "price_type":
            valid = value in ("token", "count", "free")
        else:
            valid = (value is None and default is None) or (
                type(value) in (int, float) and 0 <= value <= 1.7976931348623157e308
            )
        if not valid:
            return None
    return terms


def legacy_unit_risk(records):
    """Simulate the old token multiplier's shape, never its applicability."""
    marker = "pricing_unit_cny_migrated"
    raw_marker = records.get(marker)
    if marker not in records:
        marker_status = "absent_from_input"
    elif raw_marker is True:
        marker_status = "present_true"
    elif raw_marker is False:
        marker_status = "present_false"
    else:
        marker_status = "invalid"

    rows = Counter()
    for key, row in records.items():
        if not key.startswith("price:"):
            continue
        name = identity(key.removeprefix("price:"))
        if not isinstance(row, dict) or not name or identity(row.get("model_name")) != name:
            rows["invalid_record"] += 1
            continue
        terms = price_terms(row)
        if terms is None:
            rows["invalid_record"] += 1
            continue
        if terms[4] != "token":
            rows["non_token_out_of_transform"] += 1
            continue
        inputs = (v for v in terms[:3] if v is not None)
        if not all(math.isfinite(float(v) * 1000.0) for v in inputs):
            rows["token_transform_overflow"] += 1
        elif any(terms[:3]):
            rows["token_value_changes_if_scaled"] += 1
        else:
            rows["token_values_unchanged_if_scaled"] += 1
        if "input_price" not in row or "output_price" not in row:
            rows["token_base_field_defaulted"] += 1
    return {
        "legacy_unit_marker": marker_status,
        "row_counts": dict(sorted(rows.items())),
        "unit_provenance": "not_proven",
        "automatic_transform_allowed": False,
    }


def preview(records, source):
    findings = defaultdict(set)
    prices = defaultdict(list)
    declared = set()
    targets = defaultdict(set)
    fingerprint_data = {}
    for key, value in records.items():
        if key.startswith("price:"):
            suffix = key.removeprefix("price:")
            name = identity(suffix)
            if not isinstance(value, dict) or not name or identity(value.get("model_name")) != name:
                findings["invalid_price_record"].add(name or "(empty)")
                continue
            terms = price_terms(value)
            if terms is None:
                findings["invalid_price_record"].add(name)
                continue
            prices[name].append((suffix, terms))
            fingerprint_data[key] = {"model_name": value["model_name"], **dict(zip(PRICE_FIELDS, terms))}
            if terms[4] == "free":
                findings["explicit_free"].add(name)
            if terms[5] is False:
                findings["unlisted"].add(name)
        elif key.startswith("channel:") and isinstance(value, dict) and value.get("status", "enabled") == "enabled":
            models = declared_names(value.get("models") or value.get("discovered_models"))
            declared.update(models)
            mapping = value.get("model_mapping")
            if isinstance(mapping, dict):
                for alias, target in mapping.items():
                    a, b = identity(alias), identity(target)
                    if a in models and b and a != b:
                        targets[a].add(b)

    mappings = records.get("model_mappings")
    if isinstance(mappings, list):
        for row in mappings:
            if not isinstance(row, dict) or row.get("enabled", True) is not True:
                continue
            a, b = identity(row.get("alias")), identity(row.get("target"))
            if a and b and a != b:
                targets[a].add(b)
    elif "model_mappings" not in records and isinstance(records.get("model_custom_map"), dict):
        disabled = declared_names(records.get("model_custom_map_disabled", []))
        for alias, target in records["model_custom_map"].items():
            a, b = identity(alias), identity(target)
            if a and b and a != b and a not in disabled:
                targets[a].add(b)

    for name, candidates in prices.items():
        if len(candidates) > 1:
            findings["duplicate_price_identity"].add(name)
            if len({terms for _, terms in candidates}) > 1:
                findings["conflicting_price_identity"].add(name)
        if name not in declared and not (targets.get(name, set()) & declared):
            findings["priced_without_enabled_declaration"].add(name)

    ratio_config = records.get("ratio_config")
    model_ratios = ratio_config.get("model_ratio") if isinstance(ratio_config, dict) else None
    ratios = defaultdict(set)
    if isinstance(model_ratios, dict):
        for key, value in model_ratios.items():
            name = identity(key)
            if name and type(value) in (int, float) and 0 <= value <= 1.7976931348623157e308:
                ratios[name].add(value)
                fingerprint_data.setdefault("model_ratios", {})[key] = value
            else:
                findings["invalid_model_ratio"].add(name or "(empty)")
    for name, values in ratios.items():
        if len(values) > 1:
            findings["conflicting_model_ratio"].add(name)

    for name in declared | {alias for alias, values in targets.items() if values & declared}:
        if name not in prices:
            findings["declared_without_sales_price"].add(name)
    for alias, upstreams in targets.items():
        upstream_terms = {
            terms for upstream in upstreams for _, terms in prices.get(upstream, ())
        }
        if alias not in prices and upstream_terms:
            findings["upstream_price_without_alias_price"].add(alias)
        if len(upstream_terms) > 1:
            findings["different_upstream_price_candidates"].add(alias)
        upstream_ratios = {ratio for upstream in upstreams for ratio in ratios.get(upstream, ())}
        if len(upstream_ratios) > 1:
            findings["different_upstream_ratio_candidates"].add(alias)

    return {
        "status": "preview_complete",
        "format": source,
        "legacy_unit_risk": legacy_unit_risk(records),
        "scope": "stored_sales_catalog_and_direct_mapping_hints_only",
        "price_fields_fingerprint": hashlib.sha256(stable(fingerprint_data).encode()).hexdigest(),
        "findings": {category: sorted(names) for category, names in sorted(findings.items()) if names},
        "writes": 0,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("backup", type=Path)
    args = parser.parse_args()
    try:
        source, records = read_records(args.backup)
        result = preview(records, source)
    except (OSError, ValueError, RecursionError):
        print('{"status":"invalid_or_unsupported_backup","writes":0}')
        return 2
    print(json.dumps(result, ensure_ascii=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
