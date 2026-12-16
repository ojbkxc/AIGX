#!/usr/bin/env python3
"""Read-only, offline inventory of AIGX online-restore protections."""
import json
import math
import os
from pathlib import Path
import stat
import sys

MAX_BYTES = 32 * 1024 * 1024
# Keep in parity with requires_offline_restore and is_sales_pricing_storage_key.
FAMILIES = {
    "user:": "users",
    "order:": "topup_orders",
    "suborder:": "subscription_orders",
    "usersub:": "subscriptions",
    "wallet_event:": "wallet_ledger",
    "redemption:": "redemption_records",
    "redemption_code:": "redemption_indexes",
    "checkin:": "checkins",
    "price:": "sales_model_prices",
}
EXACT_FAMILIES = {
    "ratio_config": "sales_ratios",
    "tool_price_setting.prices": "sales_tool_prices",
    "pricing_seeded": "sales_catalog_markers",
    "pricing_unit_cny_migrated": "sales_catalog_markers",
}


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def reject_constant(_):
    raise ValueError("invalid JSON constant")


def finite_float(raw):
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError("out of range")
    return value


def is_i64(value):
    return type(value) is int and -(2**63) <= value < 2**63


def parse_json(raw):
    return json.loads(
        raw.decode("utf-8-sig"),
        object_pairs_hook=unique_object,
        parse_constant=reject_constant,
        parse_float=finite_float,
    )


def response(status, *, format_name=None, **counts):
    return {
        "status": status,
        "format": format_name,
        "scope": "offline_prefix_inventory_only",
        **counts,
    }


def inspect(path):
    try:
        # Refuse devices and pipes (including a path changed after the first stat).
        if not stat.S_ISREG(path.stat().st_mode):
            return response("not_regular_file")
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode):
                return response("not_regular_file")
            if info.st_size > MAX_BYTES:
                return response("size_limit")
            header = source.readline(4096)
            if header.startswith(b"SQLite format 3\x00"):
                return response("native_backup_unsupported", format_name="sqlite")
            try:
                first = parse_json(header)
            except (ValueError, RecursionError):
                first = None
            if isinstance(first, dict) and first.get("magic") == "AIGXBAK1":
                return response("encrypted_unsupported", format_name="aigxbak1")
            data = header + source.read(MAX_BYTES + 1 - len(header))
            if len(data) > MAX_BYTES:
                return response("size_limit")
        doc = parse_json(data)
        if not isinstance(doc, dict):
            return response("unknown_format")
        if doc.get("magic") == "AIGXBAK1":
            return response("encrypted_unsupported", format_name="aigxbak1")
        if doc.get("format") == "aigx-cloud-sync" and "entries" in doc and not {"kv", "magic"}.intersection(doc):
            name = "cloudsync_snapshot"
            records = doc["entries"]
        elif "kv" in doc and not {"format", "entries", "magic"}.intersection(doc):
            name = "plain_backup"
            records = doc["kv"]
        else:
            return response("unknown_format")
        if type(doc.get("version")) is not int or doc["version"] != 1:
            return response("unsupported_version", format_name=name)
        if (
            not is_i64(doc.get("exported_at"))
            or not isinstance(records, dict)
            or any(not key or utf8_bytes(key) > 512 for key in records)
        ):
            return response("invalid_document", format_name=name)
        if name == "plain_backup" and (type(doc.get("include_logs")) is not bool or not records):
            return response("invalid_document", format_name=name)
        if name == "cloudsync_snapshot" and (
            not isinstance(doc.get("device", ""), str)
            or any(
                not isinstance(entry, dict)
                or "value" not in entry
                or not is_i64(entry.get("updated_at", 0))
                for entry in records.values()
            )
        ):
            return response("invalid_document", format_name=name)
        counts = dict.fromkeys((*FAMILIES.values(), *EXACT_FAMILIES.values()), 0)
        for key in records:
            exact_family = EXACT_FAMILIES.get(key)
            if exact_family is not None:
                counts[exact_family] += 1
                continue
            for prefix, family in FAMILIES.items():
                if key.startswith(prefix):
                    counts[family] += 1
                    break
        protected = sum(counts.values())
        return response(
            "inventory_complete",
            format_name=name,
            records=len(records),
            protected_from_online_restore=protected,
            unclassified_for_restore=len(records) - protected,
            protected_families=counts,
        )
    except OSError:
        return response("file_unreadable")
    except (ValueError, RecursionError):
        return response("invalid_json")


def utf8_bytes(value):
    return len(value.encode("utf-8"))


def main(args):
    if len(args) != 1:
        result = response("usage: python3 tools/financial_backup_preflight.py BACKUP_FILE")
    else:
        result = inspect(Path(args[0]))
    print(json.dumps(result, ensure_ascii=True))
    return 0 if result["status"] == "inventory_complete" else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
