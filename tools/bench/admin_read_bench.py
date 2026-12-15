#!/usr/bin/env python3
"""Offline synthetic AIGX admin-read regression and microbenchmark (stdlib only)."""

from __future__ import annotations

import argparse
import json
import platform
import random
import re
import sqlite3
import statistics
import time
from collections.abc import Callable
from contextlib import closing
from pathlib import Path

LOG_PREFIX = "reqlog:"
LOG_UPPER = LOG_PREFIX + chr(0x10FFFF)
SQL_SOURCE = Path(__file__).resolve().parents[2] / "src/storage/sqlite.rs"
LOG_CASES = [
    ("owner_latest", "user-007", None, None, None, None, 1),
    ("filtered_day", "user-007", 1_700_001_000, 1_700_008_000, "public-2", "ok", 1),
    ("admin_time_page_two", None, 1_700_001_000, 1_700_008_000, None, "error", 2),
    ("narrow_import_boundary", "user-007", -17, -17, None, None, 1),
    ("empty_page", "user-007", None, None, None, None, 100),
]


def bounded_int(low: int, high: int) -> Callable[[str], int]:
    def parse(raw: str) -> int:
        value = int(raw)
        if not low <= value <= high:
            raise argparse.ArgumentTypeError(f"expected {low}..{high}")
        return value

    return parse


def load_query(source: Path) -> str | None:
    """Extract production SQL so the benchmark does not carry a second copy."""
    text = source.read_text(encoding="utf-8")
    method = text.partition("pub(crate) fn request_log_candidates(")[2]
    if not method:
        return None
    query = re.search(r'prepare_cached\(\s*"(SELECT key FROM \(.*?ORDER BY key)"', method, re.S)
    if not query:
        raise ValueError("request_log_candidates SQL source changed; update extraction instead of silently benchmarking old SQL")
    # Disallow SQL outside the one synthetic SELECT. There is no persistent connection.
    result = query.group(1)
    if ";" in result:
        raise ValueError("expected a single SELECT")
    return result


def load_projection(source: Path) -> str | None:
    text = source.read_text(encoding="utf-8")
    ddl = re.search(r'"(CREATE INDEX IF NOT EXISTS idx_reqlog_projection ON kv [^";]+)"', text)
    return ddl.group(1) if ddl else None


def synthetic_logs(db: sqlite3.Connection, count: int) -> None:
    rng = random.Random(34)
    rows = []
    for i in range(count):
        timestamp = 1_700_000_000 + i * 2
        row = {
            "id": f"log-{i:05d}",
            "created_at": timestamp,
            "user_id": f"user-{rng.randrange(24):03d}" if i % 10 else None,
            "model": f"fixture-{rng.randrange(12)}",
            "origin_model": f"public-{rng.randrange(4)}",
            "status_code": 500 if i % 8 == 0 else 200,
            "debug": {"response_body": "synthetic body " * 24},
        }
        rows.append((f"reqlog:{timestamp}:{i:05d}", json.dumps(row, separators=(",", ":"))))
    for key, identifier in [("reqlog:9999999999:restored-a", "restored-a"), ("reqlog:2:restored-b", "restored-b")]:
        rows.append((key, json.dumps({"id": identifier, "created_at": -17, "user_id": "user-007"})))
    rows.extend([("reqlog:invalid", "invalid JSON fixture"), ("not-a-log:other", "{}")])
    db.execute("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    db.executemany("INSERT INTO kv VALUES (?, ?)", rows)


def scan_logs(
    db: sqlite3.Connection,
    query: str | None,
    case: tuple,
    size: int | None,
) -> tuple[list[str], int, int]:
    _label, user, start, end, model, status, page = case
    if query is None:
        keys = db.execute("SELECT key FROM kv WHERE key >= ? AND key < ? ORDER BY key", (LOG_PREFIX, LOG_UPPER))
    else:
        keys = db.execute(query, (LOG_PREFIX, LOG_UPPER, user, start, end))
    candidate_keys = [key for (key,) in keys]
    matches: list[tuple[int, str]] = []
    for key in candidate_keys:
        (raw,) = db.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
        try:
            row = json.loads(raw)
        except json.JSONDecodeError:
            continue
        ts = row["created_at"]
        if (user is not None and row.get("user_id") != user) or (
            (start is not None and ts < start) or (end is not None and ts > end)
        ):
            continue
        visible_model = row.get("origin_model") if user is not None else row.get("model")
        code = row.get("status_code", 0)
        ok = 200 <= code < 300
        if (model is not None and visible_model != model) or (
            status is not None and (status == "ok") != ok
        ):
            continue
        matches.append((ts, row["id"]))
    matches.sort(key=lambda item: -item[0])  # stable, preserving sorted key order on ties
    if size is None:
        return [identifier for _, identifier in matches], len(matches), len(candidate_keys)
    begin = (page - 1) * size
    return [identifier for _, identifier in matches[begin:begin + size]], len(matches), len(candidate_keys)


def sample(run: Callable, rounds: int) -> tuple[object, float]:
    result = run()  # warm-up is intentionally excluded
    elapsed = []
    for _ in range(rounds):
        started = time.perf_counter()
        other = run()
        elapsed.append((time.perf_counter() - started) * 1_000)
        if result != other:
            raise RuntimeError("non-repeatable synthetic read")
    return result, round(statistics.median(elapsed), 3)


def log_benchmark(query: str | None, count: int, size: int, rounds: int, projection: str | None = None) -> list[dict]:
    metrics = []
    with closing(sqlite3.connect(":memory:")) as db:
        synthetic_logs(db, count)
        if projection:
            db.execute(projection)
        for case in LOG_CASES:
            label = case[0]
            (expected_ids, exact_total, all_keys), baseline_ms = sample(
                lambda: scan_logs(db, None, case, size), rounds
            )
            if label == "narrow_import_boundary" and (expected_ids, exact_total) != (["restored-b", "restored-a"][:size], 2):
                raise RuntimeError("legacy timestamp/tie ordering regression")
            row = {"case": label, "exact_total": exact_total, "page_rows": len(expected_ids),
                   "baseline_candidates": all_keys, "baseline_median_ms": baseline_ms}
            if query is not None:
                (actual_ids, actual_total, candidates), query_ms = sample(
                    lambda: scan_logs(db, query, case, size), rounds
                )
                if actual_ids != expected_ids or actual_total != exact_total or candidates > all_keys:
                    raise RuntimeError(f"{label}: optimized query differs from exact ordered page or total")
                row.update(query_candidates=candidates, query_median_ms=query_ms)
                export_ids, export_total, export_baseline = scan_logs(db, None, case, None)
                candidate_ids, candidate_total, export_candidates = scan_logs(db, query, case, None)
                if (candidate_ids, candidate_total) != (export_ids, export_total) or export_candidates > export_baseline:
                    raise RuntimeError(f"{label}: optimized query differs from exact full export order")
                if label == "narrow_import_boundary" and export_ids != ["restored-b", "restored-a"]:
                    raise RuntimeError("export legacy timestamp/tie ordering regression")
                row.update(export_rows=export_total, export_baseline_materialized=export_baseline,
                           export_candidate_materialized=export_candidates)
            metrics.append(row)
    return metrics


def channel_projection(rows: list[dict], term: str, page: int, size: int) -> tuple[list[str], int, int]:
    matched = [r for r in rows if term in r["name"].casefold() or any(term in m.casefold() for m in r["models"])]
    total = len(matched)
    selected = matched[(page - 1) * size:page * size] if size else matched
    payload = json.dumps({"data": selected, "total": total}, separators=(",", ":")).encode()
    return [r["id"] for r in selected], total, len(payload)


def channel_benchmark(count: int, size: int, rounds: int) -> list[dict]:
    # Models the handler's filtering/slice-before-serialization, not HTTP timing.
    # Deliberately only includes masked display fields, never credentials or URLs.
    rows = [{"id": f"channel-{i:05d}", "name": f"Fixture {i:05d}", "status": "enabled",
             "models": [f"product-{i % 17}", "common-fixture"], "key_count": 4} for i in range(count)]
    metrics = []
    for label, term, page in [("all_first", "", 1), ("all_second", "", 2),
                              ("model_second", "product-3", 2), ("out_of_range", "", count + 1)]:
        (full_ids, full_total, full_bytes), full_ms = sample(lambda: channel_projection(rows, term, 1, 0), rounds)
        (ids, total, bytes_), paged_ms = sample(lambda: channel_projection(rows, term, page, size), rounds)
        if total != full_total or ids != full_ids[(page - 1) * size:page * size] or len(ids) > size:
            raise RuntimeError(f"{label}: bounded channel page differs from full ordered result")
        metrics.append({"case": label, "page": page, "exact_total": total, "page_rows": len(ids),
                        "full_response_bytes": full_bytes, "page_response_bytes": bytes_,
                        "full_median_ms": full_ms, "page_median_ms": paged_ms})
    return metrics


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--logs", type=bounded_int(100, 100_000), default=12_000)
    parser.add_argument("--channels", type=bounded_int(100, 100_000), default=4_000)
    parser.add_argument("--page-size", type=bounded_int(1, 100), default=30)
    parser.add_argument("--rounds", type=bounded_int(1, 15), default=3)
    parser.add_argument("--log-sql-source", type=Path, default=SQL_SOURCE,
                        help="sqlite.rs source path (use an alternate worktree for candidate SQL)")
    parser.add_argument("--require-candidate", action="store_true",
                        help="fail if the candidate SQL method is absent instead of reporting baseline only")
    args = parser.parse_args()
    query = load_query(args.log_sql_source)
    if query is None and args.require_candidate:
        parser.error("request_log_candidates method missing in --log-sql-source")
    print(json.dumps({
        "runtime": {"python": platform.python_version(), "sqlite": sqlite3.sqlite_version,
                    "os": platform.system(), "arch": platform.machine()},
        "fixture": {"logs": args.logs, "channels": args.channels, "page_size": args.page_size, "rounds": args.rounds,
                    "log_candidate_sql": "extracted from source" if query else "absent: baseline only"},
        "sqlite_logs": log_benchmark(query, args.logs, args.page_size, args.rounds, load_projection(args.log_sql_source)),
        "channel_projection": channel_benchmark(args.channels, args.page_size, args.rounds),
    }, indent=2))


if __name__ == "__main__":
    main()
