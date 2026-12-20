#!/usr/bin/env python3
"""Capture or verify AIGX's factual Agent2API catalog inventory (v3.7.3 / v3.7.4).

Only reads the four published index files. Does not follow package links, verify
publisher signatures, install packages, execute code or access accounts.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

BASELINES = {
    "v3.7.3": {"tag": "v3.7.3", "commit": "f1f77a082ddfc76733e9c6980f1136a9388bad84"},
    "v3.7.4": {"tag": "v3.7.4", "commit": "ba2afa31f8b6f81df4b37682f774e7399563aa49"},
}
DEFAULT_BASELINE = "v3.7.3"
CDN = "https://cdn.agent2api.dev/agent2api/feeds/"
FEEDS = {
    "official": ("plugins/catalog.json", "plugins", "schema", 1),
    "community_native": ("plugins/community-plugins.json", "plugins", "schemaVersion", 2),
    "community_native_legacy": ("plugins/community-wasm.json", "plugins", "schemaVersion", 1),
    "community_script": ("community/catalog.json", "entries", "schemaVersion", 1),
}
LIMIT = 5 * 1024 * 1024
ROOT = Path(__file__).resolve().parents[1]


def snapshot_path(baseline):
    return ROOT / f"docs/fixtures/a2a-{baseline}-catalog-inventory.json"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def text(value):
    if value is None:
        return None
    require(isinstance(value, str), "text field has unexpected type")
    require(len(value) <= 512 and not any(c in value for c in "\r\n\t"), "unclean text field")
    return value


def provider_ids(value):
    if value is None:
        return None
    require(isinstance(value, list), "provider declaration is not an array")
    result = []
    for provider in value:
        identity = text(provider["id"] if isinstance(provider, dict) else provider)
        require(identity, "missing declared provider id")
        result.append(identity)
    return sorted(result)


def row(source, entry):
    if source == "community_script":
        result = {
            "key": text(entry["source"]),
            "selector": text(entry["selector"]),
            "name": text(entry["name"]),
            "version": text(entry.get("version")),
            "kind": text(entry.get("kind")),
            "publisher": text(entry.get("publisher")),
            "repository": text(entry.get("repository")),
            "listed_installable": entry.get("installable"),
            "listed_provider_verified": entry.get("providerVerified"),
            "listed_unavailable_reason": text(entry.get("unavailableReason")),
            "declared_providers": provider_ids(entry.get("providers")),
        }
    else:
        release = entry.get("release") or (entry.get("releases") or [{}])[0]
        result = {
            "key": text(entry["id"]),
            "name": text(entry["name"]),
            "category": text(entry["category"]),
            "repository": text(entry.get("repository")),
            "version": text(entry.get("version")),
            "release_tag": text(entry.get("tag") or release.get("tag_name")),
            "prerelease": entry.get("prerelease", release.get("prerelease")),
            "listed_enabled": entry.get("enabled"),
            "declared_providers": provider_ids(entry.get("providers")),
        }
    require(result["key"] and result["name"], "missing catalog entry identity")
    for field in ("listed_installable", "listed_enabled", "listed_provider_verified", "prerelease"):
        require(result.get(field) is None or isinstance(result[field], bool), "unexpected status field")
    return result


def read(path, inputs):
    if inputs is None:
        # No redirects and no arbitrary download URLs from feed entries.
        command = ["curl", "--disable", "--fail", "--silent", "--show-error",
                   "--proto", "=https", "--connect-timeout", "10", "--max-time", "35",
                   "--max-filesize", str(LIMIT), CDN + path]
        for _ in range(3):
            response = subprocess.run(command, capture_output=True, timeout=40)
            if response.returncode == 0:
                raw = response.stdout
                break
        else:
            raise ValueError(f"could not fetch {path}: curl exit {response.returncode}")
    else:
        with (inputs / path).open("rb") as data:
            raw = data.read(LIMIT + 1)
    require(0 < len(raw) <= LIMIT, f"invalid feed size for {path}")
    return raw


def catalog_key(item):
    # In A2A's script feed "selector" is only a branch/tag/version (e.g. main).
    # The source route and its selector together identify a catalog choice.
    return item["key"], item.get("selector", "")


def project(source, raw):
    path, collection, schema_field, schema = FEEDS[source]
    value = json.loads(raw)
    require(value.get(schema_field) == schema, f"unexpected schema for {source}")
    entries = value.get(collection)
    require(isinstance(entries, list) and 0 < len(entries) <= 10_000, f"unexpected catalog for {source}")
    rows = [dict(row(source, item), source_index=index) for index, item in enumerate(entries)]
    rows.sort(key=lambda item: (catalog_key(item), item["source_index"]))
    family_field = "kind" if source == "community_script" else "category"
    count_by_family = dict(sorted(Counter(item[family_field] or "unspecified" for item in rows).items()))
    return {
        "source": source,
        "url": CDN + path,
        "schema": schema,
        "feed_updated": value.get("updatedAt", value.get("updated")),
        "feed_revision": value.get("revision", value.get("policyRevision")),
        "raw_sha256": hashlib.sha256(raw).hexdigest(),
        "raw_bytes": len(raw),
        "row_count": len(rows),
        "distinct_catalog_keys": len({catalog_key(item) for item in rows}),
        "by_family": count_by_family,
        "rows": rows,
    }


def collect(inputs, baseline):
    def capture(source):
        return project(source, read(FEEDS[source][0], inputs))

    with ThreadPoolExecutor(max_workers=len(FEEDS)) as pool:
        return {"schema": 1, "a2a": BASELINES[baseline], "feeds": list(pool.map(capture, FEEDS))}


def emit(value, stream):
    # One JSON object per row to keep updates reviewable without lossy escaping.
    encode = lambda item: json.dumps(item, ensure_ascii=False, separators=(",", ":"))
    print("{\"schema\":1,\"a2a\":" + encode(value["a2a"]) + ",\"feeds\":[", file=stream)
    for index, feed in enumerate(value["feeds"]):
        if index:
            print(",", file=stream)
        meta = {k: v for k, v in feed.items() if k != "rows"}
        print(encode(meta)[:-1] + ',\"rows\":[', file=stream)
        print(",\n".join("  " + encode(item) for item in feed["rows"]), file=stream)
        print("]}", end="", file=stream)
    print("\n]}", file=stream)


def validate(snapshot, baseline):
    require(snapshot["schema"] == 1 and snapshot["a2a"] == BASELINES[baseline], "wrong source baseline")
    feeds = snapshot["feeds"]
    require([feed["source"] for feed in feeds] == list(FEEDS), "missing or unexpected index")
    for feed in feeds:
        source = feed["source"]
        path, _, _, schema = FEEDS[source]
        require(feed["url"] == CDN + path and feed["schema"] == schema, "feed metadata mismatch")
        require(0 < feed["raw_bytes"] <= LIMIT, "feed length invalid")
        digest = feed["raw_sha256"]
        require(len(digest) == 64 and all(c in "0123456789abcdef" for c in digest), "feed digest invalid")
        rows = feed["rows"]
        keys = [(catalog_key(row), row["source_index"]) for row in rows]
        require(keys == sorted(keys) and len(keys) == feed["row_count"], "inventory is unordered or incomplete")
        require(sorted(index for _, index in keys) == list(range(len(rows))), "source row indices must cover all rows exactly once")
        require(len({key for key, _ in keys}) == feed["distinct_catalog_keys"], "distinct selector count mismatch")
        field = "kind" if source == "community_script" else "category"
        require(dict(Counter(row[field] or "unspecified" for row in rows)) == feed["by_family"], "family counts mismatch")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["capture", "verify"])
    parser.add_argument("--inputs", type=Path, help="Read archived raw feeds under this directory, as URLs' relative paths")
    parser.add_argument("--snapshot", type=Path, help="Snapshot path (defaults to the baseline's fixture)")
    parser.add_argument("--baseline", choices=sorted(BASELINES), default=DEFAULT_BASELINE)
    args = parser.parse_args()
    snapshot_path_arg = args.snapshot or snapshot_path(args.baseline)
    if args.mode == "capture":
        captured = collect(args.inputs, args.baseline)
        validate(captured, args.baseline)
        emit(captured, sys.stdout)
    else:
        snapshot = json.loads(snapshot_path_arg.read_bytes())
        validate(snapshot, args.baseline)
        if args.inputs is not None:
            require(collect(args.inputs, args.baseline) == snapshot, "raw feed digest, metadata or rows do not match the snapshot")
        for feed in snapshot["feeds"]:
            print(feed["source"], feed["row_count"], json.dumps(feed["by_family"], sort_keys=True))


if __name__ == "__main__":
    main()
