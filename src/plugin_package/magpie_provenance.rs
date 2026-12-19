//! Magpie provenance separation: distinguishes directory selector, immutable Git
//! revision, delivered artifact proof, install instance, and per-provider protocol.
//! Never accepts a Git commit ID or self-reported digest as delivered artifact proof.
#![allow(dead_code)] // Scaffolding modules are unit-tested before catalog/install wiring.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DirectorySelector {
    pub(crate) source_url: String,
    pub(crate) subdir: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImmutableGitRevision {
    pub(crate) commit_sha: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DeliveredArtifact {
    pub(crate) archive_sha256: String,
    pub(crate) member_sha256: String,
    pub(crate) publisher_key_id: String,
    pub(crate) self_reported: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InstallInstance {
    pub(crate) installation_id: String,
    pub(crate) revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProviderBinding {
    pub(crate) provider_id: String,
    pub(crate) protocol_version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProtocolSupport {
    Supported,
    Unsupported { protocol: String },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ProvenanceRefusal {
    InvalidGitRevision,
    SelfReportedDigestNotAllowed,
    GitIdCannotImpersonateArtifact,
    InvalidArtifactDigest,
    InvalidInstallInstance,
}

fn is_hex_len(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn classify_protocol(protocol_version: &str) -> ProtocolSupport {
    match protocol_version {
        "a2a-v3.7.3" | "a2a-v3.7" | "magpie-v1" => ProtocolSupport::Supported,
        other => ProtocolSupport::Unsupported {
            protocol: other.to_string(),
        },
    }
}

pub(crate) fn validate_magpie_provenance(
    _selector: &DirectorySelector,
    git_rev: &ImmutableGitRevision,
    artifact: &DeliveredArtifact,
    instance: &InstallInstance,
) -> Result<(), ProvenanceRefusal> {
    if !is_hex_len(&git_rev.commit_sha, 40) {
        return Err(ProvenanceRefusal::InvalidGitRevision);
    }
    if artifact.self_reported {
        return Err(ProvenanceRefusal::SelfReportedDigestNotAllowed);
    }
    if artifact
        .archive_sha256
        .eq_ignore_ascii_case(&git_rev.commit_sha)
        || artifact
            .member_sha256
            .eq_ignore_ascii_case(&git_rev.commit_sha)
    {
        return Err(ProvenanceRefusal::GitIdCannotImpersonateArtifact);
    }
    if !is_hex_len(&artifact.archive_sha256, 64)
        || !is_hex_len(&artifact.member_sha256, 64)
        || artifact.publisher_key_id.trim().is_empty()
    {
        return Err(ProvenanceRefusal::InvalidArtifactDigest);
    }
    if instance.installation_id.len() != 36 || instance.revision == 0 {
        return Err(ProvenanceRefusal::InvalidInstallInstance);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_selector() -> DirectorySelector {
        DirectorySelector {
            source_url: "https://github.com/aimod-cc/magpie-community".into(),
            subdir: "providers/demo".into(),
        }
    }

    fn sample_git() -> ImmutableGitRevision {
        ImmutableGitRevision {
            commit_sha: "a".repeat(40),
        }
    }

    fn sample_artifact() -> DeliveredArtifact {
        DeliveredArtifact {
            archive_sha256: "b".repeat(64),
            member_sha256: "c".repeat(64),
            publisher_key_id: "pub-key-1".into(),
            self_reported: false,
        }
    }

    fn sample_instance() -> InstallInstance {
        InstallInstance {
            installation_id: "11111111-1111-1111-1111-111111111111".into(),
            revision: 1,
        }
    }

    #[test]
    fn rejects_self_reported_digest_and_git_id_impersonation() {
        let mut art = sample_artifact();
        art.self_reported = true;
        assert_eq!(
            validate_magpie_provenance(&sample_selector(), &sample_git(), &art, &sample_instance()),
            Err(ProvenanceRefusal::SelfReportedDigestNotAllowed)
        );

        let mut art2 = sample_artifact();
        art2.archive_sha256 = sample_git().commit_sha;
        assert_eq!(
            validate_magpie_provenance(
                &sample_selector(),
                &sample_git(),
                &art2,
                &sample_instance()
            ),
            Err(ProvenanceRefusal::GitIdCannotImpersonateArtifact)
        );
    }

    #[test]
    fn marks_unknown_protocol_unsupported_without_affecting_approved() {
        assert_eq!(classify_protocol("a2a-v3.7.3"), ProtocolSupport::Supported);
        assert_eq!(
            classify_protocol("a2a-v99.0-unknown"),
            ProtocolSupport::Unsupported {
                protocol: "a2a-v99.0-unknown".into()
            }
        );
        assert!(validate_magpie_provenance(
            &sample_selector(),
            &sample_git(),
            &sample_artifact(),
            &sample_instance()
        )
        .is_ok());
    }
}
