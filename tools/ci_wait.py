#!/usr/bin/env python3
"""轮询 AIGX CI 构建 workflow run 状态，完成后输出 artifact 下载信息。"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

REPO = os.environ.get("GITHUB_REPOSITORY", "ojbkxc/AIGX")


def load_token() -> str:
    env_token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if env_token:
        return env_token
    root = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
    cfg = Path(root, ".git", "config").read_text(encoding="utf-8")
    match = re.search(r"https://(?:[^:@]+:)?([^@]+)@github\.com", cfg)
    if not match:
        raise RuntimeError("No GitHub token found in env or .git/config")
    return match.group(1)


TOKEN = load_token()
TARGET_COMMIT = sys.argv[1] if len(sys.argv) > 1 else None

def api(url):
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {TOKEN}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "aigx-deploy",
    })
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())

deadline = time.time() + 1500  # 最长等 25 分钟
target_run_id = None
while time.time() < deadline:
    if target_run_id is not None:
        run = api(f"https://api.github.com/repos/{REPO}/actions/runs/{target_run_id}")
    else:
        runs = api(f"https://api.github.com/repos/{REPO}/actions/runs?per_page=10")["workflow_runs"]
        run = next(
            (r for r in runs if (not TARGET_COMMIT or r["head_sha"].startswith(TARGET_COMMIT))),
            None,
        )
        if run is None:
            print(f"[{time.strftime('%H:%M:%S')}] 尚无匹配的 run，等待 ...", flush=True)
            time.sleep(30)
            continue
        target_run_id = run["id"]
    print(f"[{time.strftime('%H:%M:%S')}] run {run['id']} {run['name']} {run['status']}/{run['conclusion']} ...", flush=True)
    if run["status"] == "completed":
        print(f"DONE {run['id']} conclusion={run['conclusion']}")
        if run["conclusion"] == "success":
            arts = api(f"https://api.github.com/repos/{REPO}/actions/runs/{run['id']}/artifacts")
            for a in arts["artifacts"]:
                print(f"ARTIFACT {a['name']} id={a['id']} size={a['size_in_bytes']}")
        sys.exit(0 if run["conclusion"] == "success" else 1)
    time.sleep(30)

print("TIMEOUT")
sys.exit(2)
