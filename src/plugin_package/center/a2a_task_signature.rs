//! Independent verifier for the documented Agent2API task-script-v1 message.
//!
//! Only the exact ZIP and module already selected by the package-center pins
//! may reach this adapter. Trust is passed in from the explicitly configured
//! source. No fallback to detached signatures and no implicit publisher key.
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{DeclaredSignature, SignatureDeclarationState, TrustedKey};
use crate::plugin_package::{self, Finding, PackageKind};

#[derive(Deserialize)]
struct Manifest {
    id: String,
    version: String,
    category: String,
    target: String,
    entry: Option<String>,
    signature: Option<EmbeddedSignature>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmbeddedSignature {
    algorithm: String,
    key_id: String,
    value: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct VerifiedPublisher {
    pub(super) key_id: String,
    pub(super) public_key_sha256: String,
}

pub(super) fn verify(
    archive: &[u8],
    module: &[u8],
    expected_id: &str,
    expected_version: &str,
    trusted: &[TrustedKey],
    declared: &DeclaredSignature,
) -> Result<VerifiedPublisher, &'static str> {
    // Source configuration chooses one protocol, never try another on failure.
    if declared.state != SignatureDeclarationState::Absent {
        return Err("a2a_task_signature_mixed_formats");
    }
    let script = std::str::from_utf8(module).map_err(|_| "a2a_task_invalid_source_utf8")?;
    let mut zip = plugin_package::open_checked_archive(
        archive,
        PackageKind::ScheduledTask.max_declared_bytes(),
    )
    .map_err(|_| "a2a_task_invalid_signed_manifest")?;
    let manifest: Manifest = plugin_package::read_manifest(
        &mut zip,
        "pack.json",
        Finding::MissingPack,
        Finding::InvalidPack,
    )
    .map_err(|_| "a2a_task_invalid_signed_manifest")?;
    if manifest.id != expected_id
        || manifest.version != expected_version
        || manifest.category != "scheduled_task"
        || manifest.target != "task-script"
        || manifest
            .entry
            .as_deref()
            .is_some_and(|entry| entry != "script.js")
        || zip.by_name("script.js").is_err()
    {
        return Err("a2a_task_invalid_signed_identity");
    }
    let signature = manifest.signature.ok_or("a2a_task_missing_signature")?;
    if signature.algorithm != "ed25519" || !super::valid_key_id(&signature.key_id) {
        return Err("a2a_task_invalid_signature_metadata");
    }
    let public_key = trusted
        .iter()
        .find(|key| key.key_id == signature.key_id)
        .ok_or("a2a_task_unknown_key")?;
    let value = base64::engine::general_purpose::STANDARD
        .decode(signature.value)
        .map_err(|_| "a2a_task_invalid_signature_encoding")?;
    if value.len() != 64 {
        return Err("a2a_task_invalid_signature_encoding");
    }
    // Agent2API docs/task-plugins.md §6.2: exact UTF-8 bytes, LF separators,
    // lowercase SHA-256 of the unmodified script, and no trailing LF.
    let digest = hex::encode(Sha256::digest(module));
    let public_key = hex::decode(&public_key.public_key).map_err(|_| "invalid_trusted_key")?;
    let message = format!("task-script-v1\n{expected_id}\n{expected_version}\n{digest}");
    if !super::verify_ed25519(&public_key, message.as_bytes(), &value) {
        return Err("a2a_task_bad_signature");
    }
    // Parse only the bounded declaration with the same policy parser used on
    // enable, before evidence can be approved. Never initialize a JS runtime.
    crate::plugin_runtime::task::TaskSpec::parse(script).map_err(|_| "a2a_task_invalid_policy")?;
    Ok(VerifiedPublisher {
        key_id: signature.key_id,
        public_key_sha256: hex::encode(Sha256::digest(&public_key)),
    })
}
