#!/usr/bin/env python3
"""Read-only regression for a real Magpie community catalog/manifest pair.

Run with python3 tests/magpie-discovery/test_community_source_provenance.py.
No network, package execution, trust store, or production admission hooks.
"""
from dataclasses import dataclass, replace
import re
import unittest


@dataclass(frozen=True)
class ObservedSource:
    repository: str
    selector: str
    npm_name: str
    npm_version: str
    commit: str
    manifest_blob: str
    providers: tuple[str, ...]
    archive_sha256: str | None = None


# Observed provider list: https://github.com/magpie-community/plugins/blob/a53b0dad1ef3c4e86ed990eab3979bd788e0962e/README.md
# Manifest: https://github.com/magpie-community/plugins/blob/a53b0dad1ef3c4e86ed990eab3979bd788e0962e/packages/agnes-code/package.json
OBSERVED = ObservedSource(
    repository="magpie-community/plugins",
    selector="packages/agnes-code",
    npm_name="@magpie-community/opencode-agnes-code-auth",
    npm_version="0.3.4",
    commit="a53b0dad1ef3c4e86ed990eab3979bd788e0962e",
    manifest_blob="dc91f8b4247f68c2ff9718687291ef5d1036e8a0",
    providers=("agnes-code", "agnes-code-cn"),
)


def fixture_state(actual: ObservedSource, provider: str) -> str:
    """Compare to the observed fixture, not a production trust decision."""
    if not re.fullmatch(r"[0-9a-f]{40}", actual.commit):
        return "revision_unresolved"
    if replace(actual, archive_sha256=None) != OBSERVED:
        return "source_metadata_mismatch"
    if provider not in actual.providers:
        return "provider_not_evidenced"
    # The review has no checked delivery archive. A caller-provided pin,
    # manifest Git blob ID or commit cannot supply that missing observation.
    return "delivery_pin_not_evidenced"


class CommunitySourceTest(unittest.TestCase):
    def test_each_provider_is_scoped_to_the_observed_package(self):
        for provider in OBSERVED.providers:
            self.assertEqual(fixture_state(OBSERVED, provider), "delivery_pin_not_evidenced")
        for identity in (OBSERVED.npm_name, OBSERVED.selector, "agnes"):
            self.assertEqual(fixture_state(OBSERVED, identity), "provider_not_evidenced")

    def test_moving_ref_and_other_sources_are_not_the_reviewed_manifest(self):
        self.assertEqual(fixture_state(replace(OBSERVED, commit="main"), "agnes-code"),
                         "revision_unresolved")
        for change in (
            {"commit": "1" * 40}, {"manifest_blob": "2" * 40},
            {"selector": "packages/agnes"}, {"repository": "example/plugins"},
            {"npm_name": "@magpie-community/opencode-agnes-auth"},
            {"npm_version": "0.3.5"}, {"providers": ("agnes-code",)},
        ):
            with self.subTest(change=change):
                self.assertEqual(fixture_state(replace(OBSERVED, **change), "agnes-code"),
                                 "source_metadata_mismatch")

    def test_unreviewed_claim_cannot_fill_missing_archive_pin(self):
        claimed = replace(OBSERVED, archive_sha256="3" * 64)
        self.assertEqual(fixture_state(claimed, "agnes-code"), "delivery_pin_not_evidenced")


if __name__ == "__main__":
    unittest.main()
