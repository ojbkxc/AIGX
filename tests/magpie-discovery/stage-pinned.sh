#!/usr/bin/env bash
# Prepare the exact pinned originals as data, never execute them on the host.
set -euo pipefail
stage="${1:?private empty fixture staging directory required}"
test -d "$stage"
get() {
  curl --silent --show-error --fail --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 15 --max-time 120 --max-filesize "$1" -o "$stage/$2" "$3"
  printf '%s  %s\n' "$4" "$stage/$2" | sha256sum --check --strict
}
get 52000000 bun.zip 'https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip' \
  94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
get 1048576 provider.tgz 'https://registry.npmjs.org/magpie-provider-litellm/-/magpie-provider-litellm-0.1.5.tgz' \
  2cf8727c87077ff93c76e294c8bb76501bf89c39c52b3dd06409107779aa11f7
get 2097152 zod.tgz 'https://registry.npmjs.org/zod/-/zod-4.6.7.tgz' \
  84efd155bed93270286e793fc951be270b536cbd5b0eeb111f0fa3967201d698

install -d -m 0755 "$stage/probe"
unzip -p "$stage/bun.zip" bun-linux-x64/bun > "$stage/probe/bun"
chmod 0555 "$stage/probe/bun"
install -m 0444 tests/magpie-discovery/smoke.mjs tests/magpie-discovery/gateway-probe.mjs "$stage/probe/"
# Materialize exact data files independently; no npm/Bun install, install hooks or symlinks.
python3 - "$stage" <<'PY'
import json, re, shutil, sys, tarfile
from pathlib import Path, PurePosixPath
stage = Path(sys.argv[1])
for tar_name, package, version in [
    ("provider.tgz", "magpie-provider-litellm", "0.1.5"),
    ("zod.tgz", "zod", "4.6.7"),
]:
    out = stage / "probe" / "node_modules" / package
    out.mkdir(parents=True, exist_ok=False)
    seen = set()
    total = 0
    with tarfile.open(stage / tar_name, "r:gz") as src:
        for i, member in enumerate(src, start=1):
            assert i <= 2400
            parts = PurePosixPath(member.name).parts
            assert len(parts) >= 2 and parts[0] == "package"
            assert len(parts) <= 16 and all(re.fullmatch(r"[A-Za-z0-9._@+-]{1,128}", x)
                                           and x not in {".", ".."} for x in parts)
            assert parts not in seen
            seen.add(parts)
            dest = out.joinpath(*parts[1:])
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            assert member.isfile() and 0 <= member.size <= 2*1024*1024
            total += member.size
            assert total <= 16*1024*1024
            dest.parent.mkdir(parents=True, exist_ok=True)
            with src.extractfile(member) as data, dest.open("xb") as target:
                shutil.copyfileobj(data, target, 65536)
            dest.chmod(0o444)
    doc = json.loads((out / "package.json").read_bytes())
    assert (doc["name"], doc["version"]) == (package, version)
    for key in ("optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"):
        assert not doc.get(key)
    if package == "zod":
        assert not doc.get("dependencies")
    else:
        assert doc["dependencies"] == {"zod": "4.6.7"}
        assert doc["main"] == "./src/index.ts"
PY
