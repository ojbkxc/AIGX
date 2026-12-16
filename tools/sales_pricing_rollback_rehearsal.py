#!/usr/bin/env python3
"""Rehearse a sales-price rollback using an embedded, synthetic JSON copy only."""
import copy
import hashlib
import json
import sys

ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
REVIEW_EVIDENCE = {
    "source": "synthetic_operator_review", "unit": "CNY_per_million_tokens",
    "decision": "replace_exact_sale_input_price",
}


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, allow_nan=False, separators=(",", ":"))


def digest(value):
    return hashlib.sha256(canonical(value).encode("ascii")).hexdigest()


def price_identity(key):
    return key.removeprefix("price:").strip().translate(ASCII_LOWER)


def fixture():
    alias = {"model_name": "sale-alias", "price_type": "token", "input_price": 8, "output_price": 12,
             "cache_price": 2, "count_price": None, "listed": True}
    before = {
        "price:sale-alias": alias,
        "price:upstream-also-sold": {**alias, "model_name": "upstream-also-sold", "input_price": 19},
        "ratio_config": {"model_ratio": {"sale-alias": 1.5}, "group_ratio": {"customer-group": 1}},
        "pricing_unit_cny_migrated": True,
        "channel:synthetic": {"models": ["sale-alias", "upstream-also-sold"],
                              "model_mapping": {"sale-alias": "upstream-also-sold"}},
        "wallet:synthetic": {"balance": 1000},
    }
    # Review specifies an independent destination; it is never inferred from the upstream.
    after = {
        **copy.deepcopy(before),
        "price:sale-alias": {"model_name": "sale-alias", "price_type": "token", "input_price": 11,
                             "output_price": 12, "cache_price": 2, "count_price": None, "listed": True},
    }
    reviewed = {"key": "price:sale-alias", "evidence": REVIEW_EVIDENCE.copy(), "before": copy.deepcopy(alias),
                "after": copy.deepcopy(after["price:sale-alias"])}
    return before, after, reviewed


def changed_fields(a, b):
    if set(a) != set(b):
        raise ValueError("rehearsal cannot add or remove fields")
    return sorted(name for name in a if canonical(a[name]) != canonical(b[name]))


def verify_pair(before, after, reviewed):
    key = reviewed.get("key")
    if not isinstance(key, str) or not key.startswith("price:") or not price_identity(key):
        raise ValueError("not an exact existing sale key")
    model = key.removeprefix("price:")
    for snapshot, expected in ((before, reviewed.get("before")), (after, reviewed.get("after"))):
        if not isinstance(expected, dict) or key not in snapshot:
            raise ValueError("missing source or destination")
        if any(other.startswith("price:") and other != key and price_identity(other) == price_identity(key)
               for other in snapshot):
            raise ValueError("ambiguous sale identity")
        if expected.get("model_name") != model or expected.get("price_type") != "token":
            raise ValueError("invalid model or billing mode")
        if canonical(snapshot[key]) != canonical(expected):
            raise ValueError("review does not match exact recorded row")
    if changed_fields(before, after) != [key]:
        raise ValueError("review cannot change other sales or protected data")
    if reviewed.get("evidence") != REVIEW_EVIDENCE:
        raise ValueError("missing explicit fixture evidence")
    old, new = reviewed["before"], reviewed["after"]
    if (changed_fields(old, new) != ["input_price"]
            or type(new["input_price"]) not in (int, float)
            or not 0 < new["input_price"] <= 1_000_000_000):
        raise ValueError("only an explicit positive fixture input price may change")
    return key


def replay_copy(current, expected, target, key):
    if digest(current) != digest(expected) or canonical(current[key]) != canonical(expected[key]):
        raise ValueError("stale rehearsal copy")
    candidate = copy.deepcopy(current)
    candidate[key] = copy.deepcopy(target[key])
    if digest(candidate) != digest(target):
        raise ValueError("candidate diverges from independently expected snapshot")
    return candidate


def rehearse(before, after, reviewed):
    key = verify_pair(before, after, reviewed)
    backup_bytes = canonical(before).encode("ascii")
    backup = json.loads(backup_bytes)
    migrated = replay_copy(before, backup, after, key)
    restored = replay_copy(migrated, after, backup, key)
    return {
        "status": "synthetic_copy_rehearsed", "changed_sale_count": 1, "writes": 0,
        "before_matches_backup": digest(before) == digest(backup),
        "after_matches_reviewed": digest(migrated) == digest(after),
        "rollback_matches_backup": canonical(restored).encode("ascii") == backup_bytes,
        "before_fingerprint": digest(backup), "after_fingerprint": digest(migrated),
        "automatic_amount_selection": False, "live_restore_verified": False,
    }


def main(argv=None):
    if argv is None:
        argv = sys.argv[1:]
    if argv:
        print(canonical({"status": "fixture_only_no_external_input", "writes": 0}))
        return 2
    print(canonical(rehearse(*fixture())))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
