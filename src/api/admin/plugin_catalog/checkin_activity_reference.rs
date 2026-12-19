//! Static compatibility evidence for exact publisher archives.
//! This table neither grants plug-in permissions nor makes runtime calls.
use serde::Serialize;

#[derive(Debug, Serialize)]
pub(super) struct Reference {
    pub(super) package: &'static str,
    pub(super) version: &'static str,
    pub(super) archive_sha256: &'static str,
    source_commit: &'static str,
    daily: &'static str,
    separate: &'static [&'static str],
}

// Public A2A catalog revision 2899 (2026-12-19) and the corresponding
// provider.info/dispatch declarations identified in publisher source.
// These archive pins identify evidence, not a signature or trust decision.
const REFERENCES: &[Reference] = &[
    Reference {
        package: "agent2api-wasm-loomy",
        version: "0.1.3",
        archive_sha256: "e1e3bbee2837051eb7c188e8b0ebaa92bccea872f0c77cd39c4a86a2891ef5c7",
        source_commit: "2a40ac3f3eae544d9cb0d8ba71266c23134f124b",
        daily: "provider_daily_checkin",
        separate: &["onboarding_reward"],
    },
    Reference {
        package: "agent2api-wasm-raccoon",
        version: "0.1.9",
        archive_sha256: "2a535cac025b3814c4eaf41348fffd82143b281c6a71b5766cbb1ad11563b2d0",
        source_commit: "143175fb7c1a7bdff7e8013740ff34cdb7aa0b07",
        daily: "provider_daily_checkin",
        separate: &["onboarding_reward"],
    },
    Reference {
        package: "agent2api-wasm-workbuddy",
        version: "0.1.8",
        archive_sha256: "f72a643a206985a69437e9ee3ac2546d0efbcac8e01cc8078dd942239e7b5fa5",
        source_commit: "e2792d01e4da30d711fca85241115b625bf579df",
        daily: "provider_daily_checkin",
        separate: &["growth_tasks", "streak_reward"],
    },
    Reference {
        package: "agent2api-wasm-workbuddy-intl",
        version: "0.1.7",
        archive_sha256: "ae2dbe176884f399f33ee29710b753d49755015a27ad91a7ad6652120ec0b7e9",
        source_commit: "5e6aba99bbf798d627274ec95bcecb64359a1dec",
        daily: "host_authorized_activity",
        separate: &["conditional_activity_reward"],
    },
    Reference {
        package: "agent2api-wasm-codearts",
        version: "0.1.3",
        archive_sha256: "10d476e7edd2d84f92e5e192caa8f6f6b5be1e878767dd49350933128bb5a013",
        source_commit: "75bda7f184491455eac3e4c398aeba232ac848c9",
        daily: "provider_daily_welfare",
        separate: &["onboarding_gift"],
    },
];

pub(super) fn find(package: &str, version: &str, digest: &str) -> Option<&'static Reference> {
    REFERENCES
        .iter()
        .find(|r| r.package == package && r.version == version && r.archive_sha256 == digest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_release_evidence_never_generalizes_to_different_bytes_or_versions() {
        for row in REFERENCES {
            assert!(find(row.package, row.version, row.archive_sha256).is_some());
            assert!(find(row.package, row.version, &"0".repeat(64)).is_none());
            assert!(find(row.package, "99.0.0", row.archive_sha256).is_none());
        }
    }

    #[test]
    fn intl_activity_and_codearts_onboarding_are_not_daily_checkin() {
        let intl = REFERENCES
            .iter()
            .find(|r| r.package.ends_with("workbuddy-intl"))
            .unwrap();
        assert_eq!(intl.daily, "host_authorized_activity");
        assert_eq!(intl.separate, ["conditional_activity_reward"]);
        let codearts = REFERENCES
            .iter()
            .find(|r| r.package.ends_with("codearts"))
            .unwrap();
        assert_eq!(codearts.daily, "provider_daily_welfare");
        assert_eq!(codearts.separate, ["onboarding_gift"]);
    }
}
