"""Fail closed unless every versioned release asset is present and .upd hashes match."""

import argparse
import hashlib
import re
from pathlib import Path


def expected_assets(version):
    prefix = f"AIGX-{version}"
    assets = []
    for target in ("linux-amd64", "linux-arm64", "macos-x86_64", "macos-arm64"):
        assets.extend((f"{prefix}-{target}", f"{prefix}-{target}.tar.gz"))
    assets.extend(
        f"{prefix}-{suffix}"
        for suffix in ("windows-amd64.exe", "windows-amd64.zip", "server-linux-static.tar.gz")
    )
    for arch in ("amd64", "arm64"):
        name = f"{prefix}-server-linux-{arch}.upd"
        assets.extend((name, f"{name}.sha256"))
    return assets


def verify(directory, version, allow_missing_macos=False):
    names = expected_assets(version)
    if allow_missing_macos:
        names = [n for n in names if "-macos-" not in n]
    missing = [name for name in names if not (directory / name).is_file()
               or (directory / name).stat().st_size == 0]
    if missing:
        raise ValueError("Missing or empty release assets: " + ", ".join(missing))
    for name in (name for name in names if name.endswith(".upd")):
        checksum = (directory / f"{name}.sha256").read_text(encoding="ascii").split()
        if (len(checksum) != 2 or checksum[1].lstrip("*") != name
                or re.fullmatch(r"[0-9a-fA-F]{64}", checksum[0]) is None):
            raise ValueError(f"Invalid checksum manifest: {name}.sha256")
        digest = hashlib.sha256()
        with (directory / name).open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != checksum[0].lower():
            raise ValueError(f"Checksum mismatch: {name}")
    print(f"Verified {len(names)} assets and both .upd checksums")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("version")
    parser.add_argument("--allow-missing-macos", action="store_true")
    args = parser.parse_args()
    try:
        verify(args.directory, args.version, allow_missing_macos=args.allow_missing_macos)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")

