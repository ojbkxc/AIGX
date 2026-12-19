//! Verify a read-only Magpie launch report from the provisioned launcher.
//!
//! The signer is the trusted **launcher**, outside the guest. This module
//! authenticates evidence; it doesn't launch a process or authorize a runner.
//! The registry's Magpie admission refusal remains the production boundary.

use std::collections::BTreeSet;

use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Deserialize;

use super::ipc::MAX_CONTROL_FRAME_BYTES;
use super::magpie_identity_contract::{
    reconcile, InitReport, Package, PackagesReport, Session, Snapshot,
};

const DOMAIN: &[u8] = b"aigx-magpie-oci-metadata-v1\0";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct LaunchContext {
    pub(super) launcher_id: String,
    pub(super) launcher_revision: u64,
    pub(super) source_id: String,
    pub(super) source_revision: u64,
    pub(super) source_catalog_sha256: String,
    pub(super) install_id: String,
    pub(super) install_revision: u64,
    pub(super) run_generation: u64,
    pub(super) nonce: String,
    pub(super) package_name: String,
    pub(super) package_version: String,
    pub(super) package_sha256: String,
    pub(super) dependencies_sha256: String,
    pub(super) runtime_sha256: String,
    pub(super) image_sha256: String,
    pub(super) isolation_profile: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct LauncherTrust {
    pub(super) id: String,
    pub(super) revision: u64,
    pub(super) public_key: [u8; 32],
}

pub(super) struct ExpectedLaunch {
    pub(super) context: LaunchContext,
    pub(super) trusted_launcher: LauncherTrust,
}

#[derive(Clone, Copy)]
pub(super) struct CurrentTrust<'a> {
    pub(super) launcher: &'a LauncherTrust,
    pub(super) source_revision: u64,
    pub(super) install_revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Evidence {
    context: LaunchContext,
    report: GuestReport,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GuestReport {
    protocol: u16,
    nonce: String,
    package_name: String,
    archive_sha256: String,
    install_id: String,
    install_revision: u64,
    run_generation: u64,
    runtime_authorized: bool,
    init_providers: Vec<String>,
    packages: Vec<Package>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Refusal {
    StaleTrust,
    InvalidEnvelope,
    Unauthenticated,
    PinsOrSessionMismatch,
    InvalidProviderReport,
}

#[derive(Default)]
pub(super) struct MetadataSession {
    active: Option<VerifiedMetadata>,
}

struct VerifiedMetadata {
    context: LaunchContext,
    identity: Snapshot,
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn text(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.len() <= limit
        && !value.chars().any(|c| c.is_control() || c.is_whitespace())
}

impl MetadataSession {
    pub(super) fn accept(
        &mut self,
        issued: &ExpectedLaunch,
        current: &CurrentTrust<'_>,
        payload: &[u8],
        signature: &[u8],
        reserved_provider_ids: &BTreeSet<String>,
    ) -> Result<(), Refusal> {
        let expected = &issued.context;
        // A key rotation, source edit, or installation revision change during
        // launch invalidates old evidence even if the signature is genuine.
        if current.launcher != &issued.trusted_launcher
            || current.launcher.id != expected.launcher_id
            || current.launcher.revision != expected.launcher_revision
            || current.source_revision != expected.source_revision
            || current.install_revision != expected.install_revision
        {
            return Err(Refusal::StaleTrust);
        }
        if payload.is_empty() || payload.len() > MAX_CONTROL_FRAME_BYTES || signature.len() != 64 {
            return Err(Refusal::InvalidEnvelope);
        }
        let mut message = Vec::with_capacity(DOMAIN.len() + payload.len());
        message.extend_from_slice(DOMAIN);
        message.extend_from_slice(payload);
        UnparsedPublicKey::new(&ED25519, current.launcher.public_key)
            .verify(&message, signature)
            .map_err(|_| Refusal::Unauthenticated)?;

        let nonce = hex::decode(&expected.nonce).map_err(|_| Refusal::InvalidEnvelope)?;
        let nonce: [u8; 16] = nonce.try_into().map_err(|_| Refusal::InvalidEnvelope)?;
        if nonce == [0; 16]
            || expected.nonce != hex::encode(nonce)
            || expected.source_revision == 0
            || expected.launcher_revision == 0
            || expected.install_revision == 0
            || expected.run_generation == 0
            || !text(&expected.launcher_id, 128)
            || !text(&expected.source_id, 128)
            || !text(&expected.install_id, 128)
            || !text(&expected.package_name, 214)
            || !text(&expected.package_version, 128)
            || expected.isolation_profile != "declared_mountless_network_none_metadata_v1"
            || ![
                expected.source_catalog_sha256.as_str(),
                expected.package_sha256.as_str(),
                expected.dependencies_sha256.as_str(),
                expected.runtime_sha256.as_str(),
                expected.image_sha256.as_str(),
            ]
            .into_iter()
            .all(digest)
            || self.active.as_ref().is_some_and(|old| {
                old.context.source_id != expected.source_id
                    || old.context.install_id != expected.install_id
                    || old.context.package_name != expected.package_name
                    || old.context.source_revision > expected.source_revision
                    || old.context.install_revision > expected.install_revision
                    || old.context.run_generation >= expected.run_generation
                    || (old.context.install_revision == expected.install_revision
                        && (old.context.package_sha256 != expected.package_sha256
                            || old.context.package_version != expected.package_version
                            || old.context.dependencies_sha256 != expected.dependencies_sha256
                            || old.context.runtime_sha256 != expected.runtime_sha256
                            || old.context.image_sha256 != expected.image_sha256))
            })
        {
            return Err(Refusal::PinsOrSessionMismatch);
        }
        let evidence: Evidence =
            serde_json::from_slice(payload).map_err(|_| Refusal::InvalidEnvelope)?;
        let report = evidence.report;
        if &evidence.context != expected
            || report.protocol != 1
            || report.nonce != expected.nonce
            || report.package_name != expected.package_name
            || report.archive_sha256 != expected.package_sha256
            || report.install_id != expected.install_id
            || report.install_revision != expected.install_revision
            || report.run_generation != expected.run_generation
            || report.runtime_authorized
        {
            return Err(Refusal::PinsOrSessionMismatch);
        }
        let session = Session {
            generation: expected.run_generation,
            nonce,
        };
        let empty = Snapshot::default();
        let previous = self.active.as_ref().map_or(&empty, |old| &old.identity);
        let identity = reconcile(
            previous,
            session,
            &BTreeSet::from([expected.install_id.clone()]),
            reserved_provider_ids,
            InitReport {
                session,
                providers: report.init_providers,
            },
            PackagesReport {
                session,
                packages: report.packages,
            },
        )
        .map_err(|_| Refusal::InvalidProviderReport)?;
        // The previous metadata remains untouched unless the complete proof
        // succeeds. No call to install, activate or dispatch a runner.
        self.active = Some(VerifiedMetadata {
            context: evidence.context,
            identity,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::Ed25519KeyPair;
    use serde_json::{json, Value};
    use std::io::Read as _;

    fn raw_fixture() -> Value {
        json!({
            "launcher_id":"fixture-launcher", "launcher_revision":1,
            "source_id":"fixture-source", "source_revision":2, "source_catalog_sha256":"9".repeat(64),
            "install_id":"fixture-install", "install_revision":3, "run_generation":4,
            "nonce":"f0".repeat(16), "package_name":"@fixture/two-providers", "package_version":"1.0.0",
            "package_sha256":"a".repeat(64), "dependencies_sha256":"b".repeat(64),
            "runtime_sha256":"c".repeat(64), "image_sha256":"d".repeat(64),
            "isolation_profile":"declared_mountless_network_none_metadata_v1"
        })
    }

    fn report(context: &Value) -> Value {
        json!({
            "protocol":1, "nonce":context["nonce"], "packageName":context["package_name"],
            "archiveSha256":context["package_sha256"], "runtimeAuthorized":false,
            "installId":context["install_id"], "installRevision":context["install_revision"],
            "runGeneration":context["run_generation"], "initProviders":["fixture-west","fixture-east"],
            "packages":[{
                "id":context["install_id"], "providers":["fixture-west","fixture-east"],
                "aliases":[["west","fixture-west"],["east","fixture-east"]],
                "executionIds":["fixture-west","fixture-east"]
            }]
        })
    }

    fn launched(context: Value, trust: &LauncherTrust) -> ExpectedLaunch {
        ExpectedLaunch {
            context: serde_json::from_value(context).unwrap(),
            trusted_launcher: trust.clone(),
        }
    }

    fn signature(key: &Ed25519KeyPair, payload: &[u8]) -> Vec<u8> {
        let mut message = DOMAIN.to_vec();
        message.extend_from_slice(payload);
        key.sign(&message).as_ref().to_vec()
    }

    #[test]
    fn unauthenticated_or_stale_launch_does_not_replace_previous_generation() {
        use ring::signature::KeyPair as _;
        let key = Ed25519KeyPair::from_seed_unchecked(&[5; 32]).unwrap();
        let anchor = LauncherTrust {
            id: "fixture-launcher".into(),
            revision: 1,
            public_key: key.public_key().as_ref().try_into().unwrap(),
        };
        let current = CurrentTrust {
            launcher: &anchor,
            source_revision: 2,
            install_revision: 3,
        };
        let first = raw_fixture();
        let mut slot = MetadataSession::default();
        let first_payload =
            serde_json::to_vec(&json!({"context":first, "report":report(&first)})).unwrap();
        slot.accept(
            &launched(first.clone(), &anchor),
            &current,
            &first_payload,
            &signature(&key, &first_payload),
            &BTreeSet::new(),
        )
        .unwrap();

        let mut next = first;
        next["run_generation"] = json!(5);
        next["nonce"] = json!("08".repeat(16));
        let issued = launched(next.clone(), &anchor);
        let good = serde_json::to_vec(&json!({"context":next, "report":report(&next)})).unwrap();
        let mut wrong_pin = next.clone();
        wrong_pin["dependencies_sha256"] = json!("e".repeat(64));
        let wrong =
            serde_json::to_vec(&json!({"context":wrong_pin, "report":report(&next)})).unwrap();
        let mut staged_drift = next.clone();
        staged_drift["image_sha256"] = json!("e".repeat(64));
        let staged_drift_payload =
            serde_json::to_vec(&json!({"context":staged_drift, "report":report(&staged_drift)}))
                .unwrap();
        assert_eq!(
            slot.accept(
                &launched(staged_drift, &anchor),
                &current,
                &staged_drift_payload,
                &signature(&key, &staged_drift_payload),
                &BTreeSet::new()
            ),
            Err(Refusal::PinsOrSessionMismatch)
        );
        let mut mismatched = report(&next);
        mismatched["initProviders"] = json!(["fixture-west", "native"]);
        let wrong_owners =
            serde_json::to_vec(&json!({"context":next, "report":mismatched})).unwrap();

        for (bytes, sig, reason) in [
            (&good, vec![0; 64], Refusal::Unauthenticated),
            (
                &wrong,
                signature(&key, &wrong),
                Refusal::PinsOrSessionMismatch,
            ),
            (
                &wrong_owners,
                signature(&key, &wrong_owners),
                Refusal::InvalidProviderReport,
            ),
        ] {
            assert_eq!(
                slot.accept(&issued, &current, bytes, &sig, &BTreeSet::new()),
                Err(reason)
            );
            assert_eq!(slot.active.as_ref().unwrap().context.run_generation, 4);
        }
        let rotated = LauncherTrust {
            revision: 2,
            ..anchor.clone()
        };
        let changed = CurrentTrust {
            launcher: &rotated,
            ..current
        };
        assert_eq!(
            slot.accept(
                &issued,
                &changed,
                &good,
                &signature(&key, &good),
                &BTreeSet::new()
            ),
            Err(Refusal::StaleTrust)
        );
        assert_eq!(slot.active.as_ref().unwrap().context.run_generation, 4);
        slot.accept(
            &issued,
            &current,
            &good,
            &signature(&key, &good),
            &BTreeSet::new(),
        )
        .unwrap();
        let active = slot.active.as_ref().unwrap();
        assert_eq!(active.identity.owners.len(), 2);
        assert_eq!(active.context.run_generation, 5);
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct HostedFixture {
        context: LaunchContext,
        public_key: String,
        evidence_hex: String,
        signature: String,
    }

    #[test]
    #[ignore = "only the signed synthetic OCI report in dedicated CI"]
    fn validate_attested_synthetic_oci_report_without_runtime_admission() {
        let path = std::env::var_os("AIGX_MAGPIE_SIGNED_SYNTHETIC_REPORT").unwrap();
        let mut input = Vec::new();
        std::fs::File::open(path)
            .unwrap()
            .take(2 * MAX_CONTROL_FRAME_BYTES as u64 + 4096)
            .read_to_end(&mut input)
            .unwrap();
        let fixture: HostedFixture = serde_json::from_slice(&input).unwrap();
        let context = fixture.context;
        let anchor = LauncherTrust {
            id: context.launcher_id.clone(),
            revision: context.launcher_revision,
            public_key: hex::decode(fixture.public_key).unwrap().try_into().unwrap(),
        };
        let current = CurrentTrust {
            launcher: &anchor,
            source_revision: context.source_revision,
            install_revision: context.install_revision,
        };
        let issued = ExpectedLaunch {
            context,
            trusted_launcher: anchor.clone(),
        };
        let mut slot = MetadataSession::default();
        let payload = hex::decode(fixture.evidence_hex).unwrap();
        let signature = hex::decode(fixture.signature).unwrap();
        slot.accept(&issued, &current, &payload, &signature, &BTreeSet::new())
            .unwrap();
        assert_eq!(slot.active.as_ref().unwrap().identity.owners.len(), 2);
        assert_eq!(
            slot.accept(&issued, &current, &payload, &signature, &BTreeSet::new()),
            Err(Refusal::PinsOrSessionMismatch)
        );
        eprintln!("synthetic-magpie-attested-metadata-verified runtime_authorized=false");
    }
}
