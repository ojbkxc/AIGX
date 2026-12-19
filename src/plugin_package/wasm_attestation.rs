//! Publisher-supported signature and protocol evidence verification for
//! Agent/Web WASM and Usage Collector original artifacts.
//! Never marks unsigned packages as trusted and never invents custom signature formats.
#![allow(dead_code)] // Scaffolding modules are unit-tested before preview wiring.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WasmArtifactKind {
    AgentWasm,
    WebWasm,
    UsageCollector,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ArtifactEvidence {
    pub(crate) kind: WasmArtifactKind,
    pub(crate) archive_sha256: String,
    pub(crate) member_sha256: String,
    pub(crate) publisher_key_id: String,
    pub(crate) signature_format: String,
    pub(crate) protocol_version: String,
    pub(crate) trusted: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AttestationRefusal {
    UnsignedCannotBeTrusted,
    UnsupportedSignatureFormat,
    UnsupportedProtocol,
    InvalidDigest,
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn verify_wasm_artifact_evidence(
    evidence: &ArtifactEvidence,
) -> Result<(), AttestationRefusal> {
    if !is_sha256_hex(&evidence.archive_sha256) || !is_sha256_hex(&evidence.member_sha256) {
        return Err(AttestationRefusal::InvalidDigest);
    }
    if evidence.publisher_key_id.trim().is_empty() {
        return Err(AttestationRefusal::UnsignedCannotBeTrusted);
    }
    match evidence.signature_format.as_str() {
        "ed25519-detached-v1" | "cosign-bundle-v1" => {}
        _ => return Err(AttestationRefusal::UnsupportedSignatureFormat),
    }
    match evidence.protocol_version.as_str() {
        "a2a-v3.7.3" | "a2a-v3.7" | "usage-collector-v1" => {}
        _ => return Err(AttestationRefusal::UnsupportedProtocol),
    }
    if !evidence.trusted {
        return Err(AttestationRefusal::UnsignedCannotBeTrusted);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_evidence(kind: WasmArtifactKind, protocol: &str) -> ArtifactEvidence {
        ArtifactEvidence {
            kind,
            archive_sha256: "a".repeat(64),
            member_sha256: "b".repeat(64),
            publisher_key_id: "official-pub-2026".into(),
            signature_format: "ed25519-detached-v1".into(),
            protocol_version: protocol.into(),
            trusted: true,
        }
    }

    #[test]
    fn accepts_valid_agent_web_and_usage_collector_evidence() {
        assert!(verify_wasm_artifact_evidence(&valid_evidence(
            WasmArtifactKind::AgentWasm,
            "a2a-v3.7.3"
        ))
        .is_ok());
        assert!(verify_wasm_artifact_evidence(&valid_evidence(
            WasmArtifactKind::WebWasm,
            "a2a-v3.7.3"
        ))
        .is_ok());
        assert!(verify_wasm_artifact_evidence(&valid_evidence(
            WasmArtifactKind::UsageCollector,
            "usage-collector-v1"
        ))
        .is_ok());
    }

    #[test]
    fn rejects_unsigned_custom_format_and_unknown_protocol() {
        let mut unsigned = valid_evidence(WasmArtifactKind::AgentWasm, "a2a-v3.7.3");
        unsigned.publisher_key_id.clear();
        assert_eq!(
            verify_wasm_artifact_evidence(&unsigned),
            Err(AttestationRefusal::UnsignedCannotBeTrusted)
        );

        let mut custom_sig = valid_evidence(WasmArtifactKind::WebWasm, "a2a-v3.7.3");
        custom_sig.signature_format = "custom-op-test-sig".into();
        assert_eq!(
            verify_wasm_artifact_evidence(&custom_sig),
            Err(AttestationRefusal::UnsupportedSignatureFormat)
        );

        let mut unknown_proto = valid_evidence(WasmArtifactKind::UsageCollector, "a2a-v99.0");
        unknown_proto.protocol_version = "a2a-v99.0".into();
        assert_eq!(
            verify_wasm_artifact_evidence(&unknown_proto),
            Err(AttestationRefusal::UnsupportedProtocol)
        );
    }
}
