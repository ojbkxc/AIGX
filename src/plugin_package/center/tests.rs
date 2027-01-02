use std::io::{Cursor, Write};

use base64::engine::general_purpose;
use base64::Engine as _;
use ring::signature::KeyPair as _;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::*;

const SEED: [u8; 32] = [7_u8; 32];
const MODULE: &[u8] = b"\0asm\x01\0\0\0";
const SOURCE_URL: &str = "https://plugins.example.test/catalog.json";
const ASSET_URL: &str = "https://plugins.example.test/package.zip";

fn key_pair() -> ring::signature::Ed25519KeyPair {
    ring::signature::Ed25519KeyPair::from_seed_unchecked(&SEED).unwrap()
}

pub(super) fn public_key_input(key_id: &str) -> TrustedKeyInput {
    TrustedKeyInput {
        key_id: key_id.to_owned(),
        public_key: hex::encode(key_pair().public_key().as_ref()),
    }
}

fn perform_zip(id: &str, version: &str, requires: &[&str], origins: &[&str]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({
            "id": id,
            "version": version,
            "protocol": 1,
            "providers": [{"id": "fixture"}],
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        }),
    )
    .unwrap();
    zip.start_file("wasm.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({"abi": 1, "requires": requires, "origins": origins}),
    )
    .unwrap();
    zip.start_file("fixture.wasm", options).unwrap();
    zip.write_all(MODULE).unwrap();
    zip.finish().unwrap().into_inner()
}

fn module_sha256() -> String {
    hex::encode(Sha256::digest(MODULE))
}

fn signature_for(zip: &[u8], key_id: &str, pair: &ring::signature::Ed25519KeyPair) -> Value {
    let digest: [u8; 32] = Sha256::digest(zip).into();
    let signature = pair.sign(&digest);
    json!({
        "algorithm": "ed25519",
        "key_id": key_id,
        "signature": hex::encode(signature.as_ref())
    })
}

fn release(version: &str, zip: &[u8], module_sha: Option<&str>, signature: Option<Value>) -> Value {
    let mut asset = json!({
        "url": ASSET_URL,
        "size": zip.len(),
        "target": "wasm32-unknown-unknown",
        "sha256": hex::encode(Sha256::digest(zip))
    });
    if let Some(module_sha) = module_sha {
        asset["module_sha256"] = json!(module_sha);
    }
    let mut release = json!({"version": version, "asset": asset});
    if let Some(signature) = signature {
        release["signature"] = signature;
    }
    release
}

fn catalog(plugins: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"schemaVersion": 2, "plugins": plugins})).unwrap()
}

fn install_source(
    store: &FileStore,
    source_id: &str,
    trusted_keys: Vec<TrustedKeyInput>,
    catalog_bytes: &[u8],
) -> SourceView {
    let registry = Registry::new(store).unwrap();
    let source = registry
        .save_source(
            source_id.to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys,
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_refresh(
            source_id,
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    registry
        .record_refresh(target, catalog_bytes, "admin-a".to_owned())
        .unwrap()
}

fn verify_release(
    registry: &Registry<'_>,
    source_id: &str,
    plugin_id: &str,
    version: &str,
    zip: &[u8],
) -> anyhow::Result<PreviewRecord> {
    let source = registry
        .list_sources()?
        .into_iter()
        .find(|source| source.id == source_id)
        .ok_or_else(|| anyhow::anyhow!("fixture source missing"))?;
    let snapshot = source
        .snapshot
        .ok_or_else(|| anyhow::anyhow!("fixture snapshot missing"))?;
    let target = registry.prepare_verify(
        source_id.to_owned(),
        VerifyInput {
            plugin_id: plugin_id.to_owned(),
            version: version.to_owned(),
            expected_source_revision: source.revision,
            expected_snapshot_revision: snapshot.revision,
        },
    )?;
    registry.record_verify(target, zip, "admin-a".to_owned())
}

fn approve_input(version: &str, preview: &PreviewRecord) -> ApproveInput {
    ApproveInput {
        source_id: preview.source_id.clone(),
        version: version.to_owned(),
        expected_install_revision: 0,
        expected_preview_revision: preview.preview_revision,
        acknowledge_unsigned: true,
        confirm_permission_change: false,
    }
}

#[test]
fn source_configuration_enforces_https_domain_revision_and_persists() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let store = FileStore::open(path.clone()).unwrap();
    let registry = Registry::new(&store).unwrap();
    for url in [
        "http://plugins.example.test/catalog.json",
        "https://127.0.0.1/catalog.json",
        "https://user:secret@plugins.example.test/catalog.json",
        "https://plugins.example.test/catalog.json#fragment",
        "not a url",
    ] {
        assert!(matches!(
            registry
                .save_source(
                    "custom".to_owned(),
                    SourceInput {
                        url: url.to_owned(),
                        trusted_keys: vec![],
                        signature_format: None,
                        expected_revision: 0,
                    },
                    "admin-a".to_owned(),
                )
                .unwrap_err()
                .downcast::<Refusal>(),
            Ok(Refusal::InvalidUrl)
        ));
    }
    let source = registry
        .save_source(
            "custom".to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys: vec![public_key_input("release-key")],
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(source.revision, 1);
    assert_eq!(source.trusted_keys.len(), 1);
    assert!(source.snapshot.is_none());
    assert!(matches!(
        registry
            .save_source(
                "custom".to_owned(),
                SourceInput {
                    url: SOURCE_URL.to_owned(),
                    trusted_keys: vec![],
                    signature_format: None,
                    expected_revision: 0,
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let updated = registry
        .save_source(
            "custom".to_owned(),
            SourceInput {
                url: "https://plugins.example.test/v2/catalog.json".to_owned(),
                trusted_keys: vec![
                    public_key_input("second-key"),
                    public_key_input("first-key"),
                ],
                signature_format: None,
                expected_revision: 1,
            },
            "admin-b".to_owned(),
        )
        .unwrap();
    assert_eq!(updated.revision, 2);
    assert_eq!(
        updated
            .trusted_keys
            .iter()
            .map(|key| key.key_id.as_str())
            .collect::<Vec<_>>(),
        ["first-key", "second-key"]
    );
    assert!(matches!(
        registry
            .save_source(
                "custom".to_owned(),
                SourceInput {
                    url: SOURCE_URL.to_owned(),
                    trusted_keys: vec![],
                    signature_format: None,
                    expected_revision: 1,
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let events = registry.audit().unwrap();
    assert_eq!(events[0].action, "source_updated");
    assert_eq!(events[0].actor_id, "admin-b");
    assert_eq!(events[1].action, "source_configured");
    drop(store);
    let reopened = FileStore::open(path).unwrap();
    let registry = Registry::new(&reopened).unwrap();
    let sources = registry.list_sources().unwrap();
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0].revision, 2);
    assert_eq!(
        sources[0].url,
        "https://plugins.example.test/v2/catalog.json"
    );
}

#[test]
fn catalog_snapshot_keeps_exact_releases_and_rejects_ambiguity() {
    let zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    let signed = release(
        "1.0.0",
        &zip,
        Some(&module_sha256()),
        Some(signature_for(&zip, "release-key", &key_pair())),
    );
    let mut other = release("1.1.0", &zip, None, None);
    other["asset"]["size"] = json!(0);
    let bytes = catalog(json!([
        {"id": "fixture", "category": "agent", "name": "Fixture", "releases": [signed, other]},
        {"id": "unsupported", "category": "middleware"},
    ]));
    let parsed = parse_catalog(&bytes).unwrap();
    assert_eq!(parsed.schema_version, 2);
    assert_eq!(parsed.omitted_entries, 1);
    assert_eq!(parsed.entries.len(), 1);
    let entry = &parsed.entries[0];
    assert_eq!(entry.id, "fixture");
    assert_eq!(entry.releases.len(), 1);
    assert_eq!(entry.omitted_releases, 1);
    assert_eq!(entry.releases[0].version, "1.0.0");
    assert_eq!(entry.releases[0].target, "wasm32-unknown-unknown");
    assert_eq!(
        entry.releases[0].module_sha256.as_deref(),
        Some(module_sha256().as_str())
    );
    assert_eq!(
        entry.releases[0].signature.state,
        SignatureDeclarationState::Present
    );
    assert_eq!(
        entry.releases[0].signature.key_id.as_deref(),
        Some("release-key")
    );

    let duplicate = catalog(json!([
        {"id": "fixture", "category": "agent", "version": "1.0.0", "asset": release("1.0.0", &zip, None, None)["asset"]},
        {"id": "fixture", "category": "agent", "version": "1.1.0", "asset": release("1.1.0", &zip, None, None)["asset"]}
    ]));
    assert!(matches!(
        parse_catalog(&duplicate).unwrap_err(),
        Refusal::InvalidCatalog
    ));
    let disabled =
        serde_json::to_vec(&json!({"schemaVersion": 2, "enabled": false, "plugins": []})).unwrap();
    assert!(matches!(
        parse_catalog(&disabled).unwrap_err(),
        Refusal::InvalidCatalog
    ));
    assert!(matches!(
        parse_catalog(&vec![b' '; MAX_CATALOG_BYTES + 1]).unwrap_err(),
        Refusal::InvalidCatalog
    ));
    let malformed_signature = catalog(json!([
        {"id": "fixture", "category": "agent", "version": "1.0.0", "signature": "not-an-object",
         "asset": release("1.0.0", &zip, None, None)["asset"]}
    ]));
    let parsed = parse_catalog(&malformed_signature).unwrap();
    assert_eq!(
        parsed.entries[0].releases[0].signature.state,
        SignatureDeclarationState::Malformed
    );
    let mixed = catalog(json!([
        {"id": "fixture", "category": "agent", "version": "1.0.0",
         "asset": release("1.0.0", &zip, None, None)["asset"],
         "releases": [release("1.0.0", &zip, None, None)]}
    ]));
    let parsed = parse_catalog(&mixed).unwrap();
    assert_eq!(parsed.omitted_entries, 1);
    assert!(parsed.entries.is_empty());
}

#[test]
fn verification_distinguishes_unsigned_signature_invalid_and_digest_mismatch() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let unsigned_zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    let signed_zip = perform_zip("fixture", "1.0.1", &["clock.v1"], &[]);
    let bad_sig_zip = perform_zip("fixture", "1.0.2", &["clock.v1"], &[]);
    let digest_zip = perform_zip("fixture", "2.0.0", &["clock.v1"], &[]);
    let module_zip = perform_zip("fixture", "2.0.1", &["clock.v1"], &[]);
    let unknown_key_zip = perform_zip("fixture", "2.0.2", &["clock.v1"], &[]);
    let pair = key_pair();
    let wrong_signature = json!({
        "algorithm": "ed25519",
        "key_id": "release-key",
        "signature": "00".repeat(64)
    });
    let mut digest_release = release("2.0.0", &digest_zip, Some(&module_sha256()), None);
    digest_release["asset"]["sha256"] = json!("00".repeat(32));
    let catalog_bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [
            release("1.0.0", &unsigned_zip, Some(&module_sha256()), None),
            release(
                "1.0.1",
                &signed_zip,
                Some(&module_sha256()),
                Some(signature_for(&signed_zip, "release-key", &pair))
            ),
            release("1.0.2", &bad_sig_zip, Some(&module_sha256()), Some(wrong_signature)),
            digest_release,
            release(
                "2.0.1",
                &module_zip,
                Some(&"ab".repeat(32)),
                Some(signature_for(&module_zip, "release-key", &pair))
            ),
            release(
                "2.0.2",
                &unknown_key_zip,
                Some(&module_sha256()),
                Some(signature_for(&unknown_key_zip, "unknown-key", &pair))
            ),
        ]
    }]));
    install_source(
        &store,
        "custom",
        vec![public_key_input("release-key")],
        &catalog_bytes,
    );
    let unsigned = verify_release(&registry, "custom", "fixture", "1.0.0", &unsigned_zip).unwrap();
    assert_eq!(unsigned.verification_state, VerificationState::Unsigned);
    assert_eq!(unsigned.signature_state, SignatureState::Unsigned);
    assert_eq!(unsigned.digest_state, DigestState::Matched);
    assert_eq!(
        unsigned.module_digest_state,
        ModuleDigestState::MatchedCatalog
    );
    assert_eq!(
        unsigned.permissions.as_ref().unwrap().requires,
        vec!["clock.v1".to_owned()]
    );
    assert!(unsigned.installable());
    assert_eq!(unsigned.preview_revision, 1);

    let verified = verify_release(&registry, "custom", "fixture", "1.0.1", &signed_zip).unwrap();
    assert_eq!(verified.verification_state, VerificationState::Verified);
    assert_eq!(verified.signature_state, SignatureState::Verified);
    assert_eq!(verified.signature_detail, "verified");
    assert!(verified.installable());

    let invalid = verify_release(&registry, "custom", "fixture", "1.0.2", &bad_sig_zip).unwrap();
    assert_eq!(
        invalid.verification_state,
        VerificationState::SignatureInvalid
    );
    assert_eq!(invalid.signature_state, SignatureState::SignatureInvalid);
    assert_eq!(invalid.signature_detail, "bad_signature");
    assert!(!invalid.installable());

    let digest = verify_release(&registry, "custom", "fixture", "2.0.0", &digest_zip).unwrap();
    assert_eq!(digest.verification_state, VerificationState::DigestMismatch);
    assert_eq!(digest.digest_state, DigestState::Mismatch);
    assert_eq!(digest.signature_state, SignatureState::NotChecked);
    assert!(digest.permissions.is_none());
    assert!(!digest.installable());

    let module = verify_release(&registry, "custom", "fixture", "2.0.1", &module_zip).unwrap();
    assert_eq!(module.verification_state, VerificationState::DigestMismatch);
    assert_eq!(module.digest_state, DigestState::Matched);
    assert_eq!(module.module_digest_state, ModuleDigestState::Mismatch);
    assert!(!module.installable());

    let unknown =
        verify_release(&registry, "custom", "fixture", "2.0.2", &unknown_key_zip).unwrap();
    assert_eq!(
        unknown.verification_state,
        VerificationState::SignatureInvalid
    );
    assert_eq!(unknown.signature_detail, "unknown_key");

    let again = verify_release(&registry, "custom", "fixture", "1.0.0", &unsigned_zip).unwrap();
    assert_eq!(again.preview_revision, 2);
    assert_eq!(again.verification_state, VerificationState::Unsigned);

    assert!(matches!(
        verify_release(&registry, "custom", "fixture", "9.9.9", &unsigned_zip)
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::ReleaseNotFound)
    ));
}

#[test]
fn source_removal_is_revision_protected_and_refuses_installed_references() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    let catalog_bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [release("1.0.0", &zip, Some(&module_sha256()), None)]
    }]));
    install_source(&store, "custom", vec![], &catalog_bytes);
    let preview = verify_release(&registry, "custom", "fixture", "1.0.0", &zip).unwrap();
    let approved = registry
        .approve(
            "fixture".to_owned(),
            approve_input("1.0.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    assert!(matches!(
        registry
            .remove_source(
                "custom".to_owned(),
                RevisionInput {
                    expected_revision: 99
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    assert!(matches!(
        registry
            .remove_source(
                "custom".to_owned(),
                RevisionInput {
                    expected_revision: 1
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::InvalidState)
    ));
    assert_eq!(registry.list_sources().unwrap().len(), 1);
    registry
        .uninstall(
            "fixture".to_owned(),
            RevisionInput {
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let removed = registry
        .remove_source(
            "custom".to_owned(),
            RevisionInput {
                expected_revision: 1,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(removed.id, "custom");
    assert_eq!(removed.revision, 1);
    assert!(removed.snapshot.is_none());
    assert!(registry.list_sources().unwrap().is_empty());
    assert!(matches!(
        registry
            .remove_source(
                "custom".to_owned(),
                RevisionInput {
                    expected_revision: 1
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::NotFound)
    ));
    let events = registry.audit().unwrap();
    assert!(events.iter().any(|event| event.action == "source_removed"
        && event.source_id.as_deref() == Some("custom")
        && event.revision == Some(1)));
    let fresh = registry
        .save_source(
            "custom".to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys: vec![],
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(fresh.revision, 1);
    assert!(fresh.snapshot.is_none());
}

#[test]
fn approval_permission_change_and_lifecycle_rollback_are_revision_protected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let store = FileStore::open(path.clone()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let v1_zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    let v2_zip = perform_zip(
        "fixture",
        "1.0.1",
        &["http.v1"],
        &["https://api.example.test"],
    );
    let catalog_bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [
            release("1.0.0", &v1_zip, Some(&module_sha256()), None),
            release("1.0.1", &v2_zip, Some(&module_sha256()), None),
        ]
    }]));
    install_source(&store, "custom", vec![], &catalog_bytes);
    let v1 = verify_release(&registry, "custom", "fixture", "1.0.0", &v1_zip).unwrap();
    let mut input = approve_input("1.0.0", &v1);
    input.acknowledge_unsigned = false;
    assert!(matches!(
        registry
            .approve("fixture".to_owned(), input, "admin-a".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::UnsignedNotAcknowledged)
    ));
    let approved = registry
        .approve(
            "fixture".to_owned(),
            approve_input("1.0.0", &v1),
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(approved.revision, 1);
    assert_eq!(approved.state, PluginState::Approved);
    assert_eq!(approved.active_version, None);
    assert!(!approved.versions["1.0.0"].installed);
    assert!(
        !approved.versions["1.0.0"]
            .approval
            .permission_change_confirmed
    );
    let mut stale_preview = approve_input("1.0.0", &v1);
    stale_preview.expected_preview_revision += 1;
    stale_preview.expected_install_revision = 1;
    assert!(matches!(
        registry
            .approve("fixture".to_owned(), stale_preview, "admin-a".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let mut stale_install = approve_input("1.0.0", &v1);
    stale_install.expected_install_revision = 9;
    assert!(matches!(
        registry
            .approve("fixture".to_owned(), stale_install, "admin-a".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let mut same = approve_input("1.0.0", &v1);
    same.expected_install_revision = 1;
    let idempotent = registry
        .approve("fixture".to_owned(), same, "admin-a".to_owned())
        .unwrap();
    assert_eq!(idempotent.revision, 1);

    let enabled = registry
        .enable(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: 1,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(enabled.revision, 2);
    assert_eq!(enabled.state, PluginState::Enabled);
    assert_eq!(enabled.active_version.as_deref(), Some("1.0.0"));
    assert!(enabled.versions["1.0.0"].installed);
    let enabled_again = registry
        .enable(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: 2,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(enabled_again.revision, 2);
    assert!(matches!(
        registry
            .enable(
                "fixture".to_owned(),
                VersionActionInput {
                    version: "1.0.0".to_owned(),
                    expected_revision: 1,
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));

    let v2 = verify_release(&registry, "custom", "fixture", "1.0.1", &v2_zip).unwrap();
    let mut v2_input = approve_input("1.0.1", &v2);
    v2_input.expected_install_revision = 2;
    assert!(matches!(
        registry
            .approve("fixture".to_owned(), v2_input, "admin-a".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::PermissionChangeRequiresApproval)
    ));
    let mut v2_input = approve_input("1.0.1", &v2);
    v2_input.expected_install_revision = 2;
    v2_input.confirm_permission_change = true;
    let with_v2 = registry
        .approve("fixture".to_owned(), v2_input, "admin-b".to_owned())
        .unwrap();
    assert_eq!(with_v2.revision, 3);
    assert_eq!(with_v2.state, PluginState::Enabled);
    assert_eq!(with_v2.active_version.as_deref(), Some("1.0.0"));
    let v2_record = &with_v2.versions["1.0.1"];
    assert!(v2_record.approval.permission_change_confirmed);
    assert_eq!(
        v2_record.approval.permission_change_from.as_deref(),
        Some("1.0.0")
    );
    assert!(!v2_record.installed);
    assert!(matches!(
        registry
            .upgrade(
                "fixture".to_owned(),
                VersionActionInput {
                    version: "1.0.1".to_owned(),
                    expected_revision: 2,
                },
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let upgraded = registry
        .upgrade(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.1".to_owned(),
                expected_revision: 3,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(upgraded.revision, 4);
    assert_eq!(upgraded.state, PluginState::Enabled);
    assert_eq!(upgraded.active_version.as_deref(), Some("1.0.1"));
    assert!(upgraded.versions["1.0.1"].installed);
    assert!(upgraded.versions["1.0.0"].installed);

    let rolled_back = registry
        .rollback(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: 4,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(rolled_back.revision, 5);
    assert_eq!(rolled_back.state, PluginState::Enabled);
    assert_eq!(rolled_back.active_version.as_deref(), Some("1.0.0"));
    assert_eq!(rolled_back.versions.len(), 2);
    let disabled = registry
        .disable(
            "fixture".to_owned(),
            RevisionInput {
                expected_revision: 5,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(disabled.revision, 6);
    assert_eq!(disabled.state, PluginState::Disabled);
    assert_eq!(disabled.active_version.as_deref(), Some("1.0.0"));
    assert_eq!(disabled.versions.len(), 2);
    let reenabled = registry
        .enable(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: 6,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(reenabled.revision, 7);
    assert_eq!(reenabled.state, PluginState::Enabled);
    let actions = registry
        .audit()
        .unwrap()
        .into_iter()
        .map(|event| event.action)
        .collect::<Vec<_>>();
    assert_eq!(
        actions.iter().map(String::as_str).collect::<Vec<_>>(),
        [
            "install_enabled",
            "install_disabled",
            "install_rolled_back",
            "install_upgraded",
            "install_approved",
            "package_previewed",
            "install_enabled",
            "install_approved",
            "package_previewed",
            "source_catalog_refreshed",
            "source_configured"
        ]
    );
    drop(store);
    let reopened = FileStore::open(path).unwrap();
    let registry = Registry::new(&reopened).unwrap();
    let installs = registry.list_installs().unwrap();
    assert_eq!(installs.len(), 1);
    assert_eq!(installs[0].revision, 7);
    assert_eq!(installs[0].state, PluginState::Enabled);
    assert_eq!(installs[0].active_version.as_deref(), Some("1.0.0"));
    assert_eq!(installs[0].versions.len(), 2);
    assert_eq!(registry.audit().unwrap().len(), 11);
}

#[test]
fn same_version_from_other_source_or_changed_bytes_never_inherits_approval() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let approved_zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    // Same plugin id/version string, different package bytes (extra origin).
    let altered_zip = perform_zip(
        "fixture",
        "1.0.0",
        &["clock.v1"],
        &["https://api.example.test"],
    );
    let bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [release("1.0.0", &approved_zip, Some(&module_sha256()), None)]
    }]));
    install_source(&store, "custom", vec![], &bytes);
    let preview = verify_release(&registry, "custom", "fixture", "1.0.0", &approved_zip).unwrap();
    let approved = registry
        .approve(
            "fixture".to_owned(),
            approve_input("1.0.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    let approved_digest = approved.versions["1.0.0"].archive_sha256.clone();
    let enabled = registry
        .enable(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(enabled.revision, 2);

    // The exact same package bytes offered by another source are still a
    // different source: the recorded approval must not be inherited silently.
    install_source(&store, "other", vec![], &bytes);
    let other_preview =
        verify_release(&registry, "other", "fixture", "1.0.0", &approved_zip).unwrap();
    assert_eq!(
        other_preview.archive_sha256.as_deref(),
        Some(approved_digest.as_str())
    );
    let mut other_input = approve_input("1.0.0", &other_preview);
    other_input.expected_install_revision = 2;
    assert!(matches!(
        registry
            .approve("fixture".to_owned(), other_input, "admin-b".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::VersionEvidenceConflict)
    ));

    // The same source re-publishing the same version with changed bytes (and
    // therefore a changed permissions digest) conflicts instead of replacing
    // the approved identity in place.
    let source = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "custom")
        .unwrap();
    let target = registry
        .prepare_refresh(
            "custom",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let altered = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [release("1.0.0", &altered_zip, Some(&module_sha256()), None)]
    }]));
    registry
        .record_refresh(target, &altered, "admin-a".to_owned())
        .unwrap();
    let altered_preview =
        verify_release(&registry, "custom", "fixture", "1.0.0", &altered_zip).unwrap();
    assert_ne!(
        altered_preview.archive_sha256.as_deref(),
        Some(approved_digest.as_str())
    );
    assert_ne!(
        altered_preview.permissions_digest.as_deref(),
        preview.permissions_digest.as_deref()
    );
    let mut altered_input = approve_input("1.0.0", &altered_preview);
    altered_input.expected_install_revision = 2;
    altered_input.confirm_permission_change = true;
    assert!(matches!(
        registry
            .approve("fixture".to_owned(), altered_input, "admin-b".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::VersionEvidenceConflict)
    ));

    // The active record keeps the original approved source and package digest.
    let installs = registry.list_installs().unwrap();
    let record = installs
        .iter()
        .find(|install| install.plugin_id == "fixture")
        .unwrap();
    assert_eq!(record.revision, 2);
    assert_eq!(record.state, PluginState::Enabled);
    assert_eq!(record.active_version.as_deref(), Some("1.0.0"));
    assert_eq!(record.versions.len(), 1);
    assert_eq!(record.versions["1.0.0"].source_id, "custom");
    assert_eq!(record.versions["1.0.0"].archive_sha256, approved_digest);
    let approvals = registry
        .audit()
        .unwrap()
        .into_iter()
        .filter(|event| event.action == "install_approved")
        .count();
    assert_eq!(approvals, 1);
}

#[test]
fn check_approval_blocks_permission_drift_and_tampered_package_identity() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    let bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [release("1.0.0", &zip, Some(&module_sha256()), None)]
    }]));
    install_source(&store, "custom", vec![], &bytes);
    let preview = verify_release(&registry, "custom", "fixture", "1.0.0", &zip).unwrap();
    let approved = registry
        .approve(
            "fixture".to_owned(),
            approve_input("1.0.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    let record = approved.versions["1.0.0"].clone();
    assert!(check_approval(&record).is_ok());

    // Permissions changed after approval (e.g. source re-published with a
    // different permission digest): explicit re-approval is required.
    let mut permission_drift = record.clone();
    permission_drift.permissions_digest = "f".repeat(64);
    let error = check_approval(&permission_drift).unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::PermissionChangeRequiresApproval)
    ));

    // The approval record is bound to the exact archive/module digests and
    // signature evidence; any drift makes it stale.
    let mut archive_drift = record.clone();
    archive_drift.approval.archive_sha256 = "0".repeat(64);
    let error = check_approval(&archive_drift).unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::ApprovalStale)
    ));

    let mut module_drift = record.clone();
    module_drift.module_sha256 = "0".repeat(64);
    let error = check_approval(&module_drift).unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::ApprovalStale)
    ));

    // The default preview is unsigned; flipping the approval or version
    // signature state to something else must invalidate the approval.
    let mut approval_signature_drift = record.clone();
    approval_signature_drift.approval.signature_state = SignatureState::Verified;
    let error = check_approval(&approval_signature_drift).unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::ApprovalStale)
    ));

    let mut rejected_verification = record.clone();
    rejected_verification.verification_state = VerificationState::DigestMismatch;
    let error = check_approval(&rejected_verification).unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::ApprovalStale)
    ));
}

#[test]
fn refreshed_snapshot_invalidates_old_preview_and_uninstall_isolates_plugins() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let a_zip = perform_zip("alpha", "1.0.0", &["clock.v1"], &[]);
    let b_zip = perform_zip("beta", "2.0.0", &["clock.v1"], &[]);
    let beta_entry = json!({
        "id": "beta", "category": "agent", "version": "2.0.0",
        "asset": release("2.0.0", &b_zip, Some(&module_sha256()), None)["asset"]
    });
    let bytes = catalog(json!([
        {"id": "alpha", "category": "agent", "version": "1.0.0",
         "asset": release("1.0.0", &a_zip, Some(&module_sha256()), None)["asset"]},
        beta_entry
    ]));
    let source = install_source(&store, "custom", vec![], &bytes);
    let alpha = verify_release(&registry, "custom", "alpha", "1.0.0", &a_zip).unwrap();
    let beta = verify_release(&registry, "custom", "beta", "2.0.0", &b_zip).unwrap();
    // No review token should expire just because the same source returned identical bytes.
    let target = registry
        .prepare_refresh(
            "custom",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let unchanged = registry
        .record_refresh(target, &bytes, "admin-a".to_owned())
        .unwrap();
    assert_eq!(unchanged.revision, source.revision);
    let original = source.snapshot.unwrap();
    let unchanged = unchanged.snapshot.unwrap();
    assert_eq!(unchanged.revision, original.revision);
    assert_eq!(unchanged.catalog_sha256, original.catalog_sha256);
    let approved_alpha = registry
        .approve(
            "alpha".to_owned(),
            approve_input("1.0.0", &alpha),
            "admin-a".to_owned(),
        )
        .unwrap();
    let approved_beta = registry
        .approve(
            "beta".to_owned(),
            approve_input("2.0.0", &beta),
            "admin-a".to_owned(),
        )
        .unwrap();
    registry
        .enable(
            "alpha".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: approved_alpha.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let beta_json_before = serde_json::to_value(
        registry
            .enable(
                "beta".to_owned(),
                VersionActionInput {
                    version: "2.0.0".to_owned(),
                    expected_revision: approved_beta.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap(),
    )
    .unwrap();
    let alpha_enabled = registry
        .list_installs()
        .unwrap()
        .into_iter()
        .find(|install| install.plugin_id == "alpha")
        .unwrap();
    let disabled = registry
        .disable(
            "alpha".to_owned(),
            RevisionInput {
                expected_revision: alpha_enabled.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(disabled.state, PluginState::Disabled);
    let uninstalled = registry
        .uninstall(
            "alpha".to_owned(),
            RevisionInput {
                expected_revision: disabled.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(uninstalled.state, PluginState::Uninstalled);
    assert!(uninstalled.versions.is_empty());
    assert_eq!(uninstalled.active_version, None);
    let beta_json_after = serde_json::to_value(
        registry
            .list_installs()
            .unwrap()
            .into_iter()
            .find(|install| install.plugin_id == "beta")
            .unwrap(),
    )
    .unwrap();
    assert_eq!(beta_json_before, beta_json_after);

    // Removing the uninstalled entry changes the catalog without changing Beta's package.
    let mut sources = registry.list_sources().unwrap();
    let source = sources.remove(0);
    let target = registry
        .prepare_refresh(
            "custom",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let changed_bytes = catalog(json!([beta_entry]));
    let refreshed = registry
        .record_refresh(target, &changed_bytes, "admin-a".to_owned())
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(refreshed.revision, 2);
    assert_ne!(refreshed.catalog_sha256, original.catalog_sha256);
    let beta_revision = registry
        .list_installs()
        .unwrap()
        .into_iter()
        .find(|install| install.plugin_id == "beta")
        .unwrap()
        .revision;
    let mut stale = approve_input("2.0.0", &beta);
    stale.expected_install_revision = beta_revision;
    assert!(matches!(
        registry
            .approve("beta".to_owned(), stale, "admin-a".to_owned())
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let new_preview = verify_release(&registry, "custom", "beta", "2.0.0", &b_zip).unwrap();
    assert_eq!(new_preview.preview_revision, 2);
    let mut refreshed_approval = approve_input("2.0.0", &new_preview);
    refreshed_approval.expected_install_revision = beta_revision;
    assert_eq!(
        registry
            .approve("beta".to_owned(), refreshed_approval, "admin-a".to_owned())
            .unwrap()
            .revision,
        beta_revision
    );

    // Only the plugin-center book exists; no native data-plane keys were touched.
    assert_eq!(store.list("").unwrap(), vec![KEY.to_owned()]);
}

#[test]
fn unchanged_catalog_does_not_keep_pending_approval_after_publisher_key_removal() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let zip = perform_zip("fixture", "1.0.0", &[], &[]);
    let signed = release(
        "1.0.0",
        &zip,
        Some(&module_sha256()),
        Some(signature_for(&zip, "release-key", &key_pair())),
    );
    let bytes = catalog(json!([{
        "id": "fixture", "category": "agent", "releases": [signed]
    }]));
    let source = install_source(
        &store,
        "custom",
        vec![public_key_input("release-key")],
        &bytes,
    );
    let preview = verify_release(&registry, "custom", "fixture", "1.0.0", &zip).unwrap();
    assert_eq!(preview.signature_state, SignatureState::Verified);
    let revised_source = registry
        .save_source(
            "custom".to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys: vec![],
                signature_format: None,
                expected_revision: source.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_refresh(
            "custom",
            RefreshInput {
                expected_revision: revised_source.revision,
            },
        )
        .unwrap();
    let revised_snapshot = registry
        .record_refresh(target, &bytes, "admin-a".to_owned())
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(revised_snapshot.catalog_sha256, preview.catalog_sha256);
    assert_eq!(revised_snapshot.source_revision, revised_source.revision);
    assert_ne!(revised_snapshot.revision, preview.snapshot_revision);
    assert!(matches!(
        registry
            .approve(
                "fixture".to_owned(),
                approve_input("1.0.0", &preview),
                "admin-a".to_owned(),
            )
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let next = verify_release(&registry, "custom", "fixture", "1.0.0", &zip).unwrap();
    assert_eq!(next.signature_state, SignatureState::SignatureInvalid);
    assert!(registry.list_installs().unwrap().is_empty());
}

#[test]
fn package_signature_base64_accepts_base64_key_material() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let zip = perform_zip("fixture", "1.0.0", &[], &[]);
    let pair = key_pair();
    let key_base64 = general_purpose::STANDARD.encode(pair.public_key().as_ref());
    let digest: [u8; 32] = Sha256::digest(&zip).into();
    let signature_base64 = general_purpose::STANDARD.encode(pair.sign(&digest).as_ref());
    let signed = release("1.0.0", &zip, Some(&module_sha256()), None);
    let bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "version": "1.0.0",
        "asset": signed["asset"].clone(),
        "signature": {
            "algorithm": "ed25519",
            "key_id": "release-key",
            "value": signature_base64
        }
    }]));
    install_source(
        &store,
        "custom",
        vec![TrustedKeyInput {
            key_id: "release-key".to_owned(),
            public_key: key_base64,
        }],
        &bytes,
    );
    let verified = verify_release(&registry, "custom", "fixture", "1.0.0", &zip).unwrap();
    assert_eq!(verified.verification_state, VerificationState::Verified);
    assert_eq!(verified.signature_state, SignatureState::Verified);
}

#[test]
fn loopback_source_override_stays_explicit_and_keeps_strict_https_by_default() {
    for raw in [
        "http://127.0.0.1:8080/catalog.json",
        "http://localhost:18080/package.zip",
    ] {
        assert!(matches!(
            validate_https_url_with(raw, false),
            Err(Refusal::InvalidUrl)
        ));
        assert!(validate_https_url_with(raw, true).is_ok(), "{raw}");
    }
    for raw in [
        "http://127.0.0.1/catalog.json",
        "http://localhost/catalog.json",
        "http://127.0.0.2:8080/catalog.json",
        "http://user@localhost:8080/catalog.json",
        "http://localhost:8080/catalog.json#fragment",
        "http://localhost.evil.test:8080/catalog.json",
        "http://[::1]:8080/catalog.json",
    ] {
        assert!(
            matches!(validate_https_url_with(raw, true), Err(Refusal::InvalidUrl)),
            "{raw}"
        );
    }
    assert!(validate_https_url_with("https://plugins.example.test/catalog.json", true).is_ok());
    assert!(validate_https_url_with("https://plugins.example.test/catalog.json", false).is_ok());
}

#[test]
fn verified_packages_persist_artifacts_and_approval_requires_exact_bytes() {
    use super::super::artifacts::ArtifactStore;
    use super::super::PackageKind;

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    install_source(
        &store,
        "custom",
        vec![],
        &catalog(json!([{
            "id": "fixture",
            "category": "agent",
            "releases": [release("1.0.0", &zip, Some(&module_sha256()), None)]
        }])),
    );
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let preview = verify_release(&registry, "custom", "fixture", "1.0.0", &zip).unwrap();
    assert!(preview.installable());
    let archive_sha = preview.archive_sha256.clone().unwrap();
    let module_sha = preview.module_sha256.clone().unwrap();
    let artifacts = ArtifactStore::new(dir.path());
    assert_eq!(
        artifacts
            .read_archive(&archive_sha, PackageKind::ProviderWasm)
            .unwrap(),
        zip
    );
    assert_eq!(
        artifacts
            .read_module(&module_sha, PackageKind::ProviderWasm)
            .unwrap(),
        MODULE
    );
    let approved = registry
        .approve(
            "fixture".to_owned(),
            approve_input("1.0.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(approved.state, PluginState::Approved);

    // Missing or tampered persisted bytes refuse approval instead of trusting
    // only the metadata digests.
    let missing_zip = perform_zip("fixture-missing", "1.0.0", &["clock.v1"], &[]);
    install_source(
        &store,
        "missing",
        vec![],
        &catalog(json!([{
            "id": "fixture-missing",
            "category": "agent",
            "releases": [release("1.0.0", &missing_zip, Some(&module_sha256()), None)]
        }])),
    );
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let missing_preview = verify_release(
        &registry,
        "missing",
        "fixture-missing",
        "1.0.0",
        &missing_zip,
    )
    .unwrap();
    let missing_archive = missing_preview.archive_sha256.clone().unwrap();
    let archive_path = artifacts
        .root()
        .join("archives")
        .join(format!("{missing_archive}.bin"));
    std::fs::remove_file(&archive_path).unwrap();
    let error = registry
        .approve(
            "fixture-missing".to_owned(),
            approve_input("1.0.0", &missing_preview),
            "admin-a".to_owned(),
        )
        .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::NotInstallable)
    ));

    let tampered_zip = perform_zip("fixture-tampered", "1.0.0", &["clock.v1"], &[]);
    install_source(
        &store,
        "tampered",
        vec![],
        &catalog(json!([{
            "id": "fixture-tampered",
            "category": "agent",
            "releases": [release("1.0.0", &tampered_zip, Some(&module_sha256()), None)]
        }])),
    );
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let tampered_preview = verify_release(
        &registry,
        "tampered",
        "fixture-tampered",
        "1.0.0",
        &tampered_zip,
    )
    .unwrap();
    let module_path = artifacts
        .root()
        .join("modules")
        .join(format!("{module_sha}.bin"));
    std::fs::write(&module_path, b"BADMOD!!").unwrap();
    let error = registry
        .approve(
            "fixture-tampered".to_owned(),
            approve_input("1.0.0", &tampered_preview),
            "admin-a".to_owned(),
        )
        .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<Refusal>(),
        Some(Refusal::NotInstallable)
    ));
}

#[test]
fn approved_atomcode_inactive_assembly_rechecks_identity_and_never_routes() {
    use super::inactive_atomcode::{Pins, PLUGIN, VERSION};
    use crate::plugin_runtime::{failure_code, registry::RunnerRegistry};

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let runners = RunnerRegistry::new();
    let zip = perform_zip(PLUGIN, VERSION, &[], &[]);
    let module = module_sha256();
    let archive = hex::encode(Sha256::digest(&zip));
    let pins = Pins {
        archive: &archive,
        module: &module,
    };

    let input = catalog(json!([{
        "id": PLUGIN,
        "category": "agent",
        "releases": [release(VERSION, &zip, Some(&module), None)]
    }]));
    install_source(&store, "custom", vec![], &input);
    let preview = verify_release(&registry, "custom", PLUGIN, VERSION, &zip).unwrap();
    let not_approved = registry.assemble_atomcode(&runners, 1, zip.clone(), &pins);
    assert!(matches!(
        not_approved.unwrap_err().downcast::<Refusal>(),
        Ok(Refusal::NotFound)
    ));
    let approval = registry
        .approve(
            PLUGIN.to_owned(),
            approve_input(VERSION, &preview),
            "admin-a".to_owned(),
        )
        .unwrap();

    let before = serde_json::to_value(registry.load_book().unwrap()).unwrap();
    let synthetic_as_original =
        registry.verify_inactive_atomcode_assembly(approval.revision, zip.clone());
    assert!(matches!(
        synthetic_as_original.unwrap_err().downcast::<Refusal>(),
        Ok(Refusal::ApprovalStale)
    ));
    let stale = registry.assemble_atomcode(&runners, approval.revision + 1, zip.clone(), &pins);
    assert!(matches!(
        stale.unwrap_err().downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let mut tampered = zip.clone();
    tampered[0] ^= 1;
    let tampered = registry.assemble_atomcode(&runners, approval.revision, tampered, &pins);
    assert!(matches!(
        tampered.unwrap_err().downcast::<Refusal>(),
        Ok(Refusal::NotInstallable)
    ));
    assert!(runners.status().is_empty());

    let evidence = registry
        .assemble_atomcode(&runners, approval.revision, zip.clone(), &pins)
        .unwrap();
    assert!(evidence.isolated_process);
    assert!(!evidence.activated);
    assert_eq!(evidence.generation, approval.revision);
    assert_eq!(evidence.package_digest, archive);
    assert_eq!(evidence.module_digest, module);
    assert_eq!(runners.versions(PLUGIN).len(), 1);
    assert!(!runners.ready_wasm_provider_with_digest());
    assert_eq!(
        runners.acquire(PLUGIN).err().unwrap().code,
        failure_code::NOT_READY
    );
    assert_eq!(
        serde_json::to_value(registry.load_book().unwrap()).unwrap(),
        before
    );

    // Even a metadata-only enable is insufficient authorization for this
    // inactive-only test seam; it must not create a second attachment.
    let enabled = registry
        .enable(
            PLUGIN.to_owned(),
            VersionActionInput {
                version: VERSION.to_owned(),
                expected_revision: approval.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let fresh = RunnerRegistry::new();
    let already_enabled = registry.assemble_atomcode(&fresh, enabled.revision, zip, &pins);
    assert!(matches!(
        already_enabled.unwrap_err().downcast::<Refusal>(),
        Ok(Refusal::InvalidState)
    ));
    assert!(fresh.status().is_empty());
}

#[test]
#[ignore = "requires exact upstream AtomCode ZIP"]
fn pinned_original_atomcode_rejects_missing_detached_signature() {
    use super::inactive_atomcode::{ORIGINAL, PLUGIN, VERSION};

    // Run with AIGX_TEST_ATOMCODE_ORIGINAL_ZIP pointing to the exact publisher
    // ZIP and select this test with --ignored. No download is performed.
    let path = std::env::var_os("AIGX_TEST_ATOMCODE_ORIGINAL_ZIP")
        .expect("set AIGX_TEST_ATOMCODE_ORIGINAL_ZIP to the exact publisher ZIP");
    let file = std::fs::File::open(path).unwrap();
    let limit = PackageKind::ProviderWasm.max_bytes();
    let mut zip = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut zip).unwrap();
    assert!(zip.len() <= limit);
    assert_eq!(hex::encode(Sha256::digest(&zip)), ORIGINAL.archive);

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let catalog_bytes = catalog(json!([{
        "id": PLUGIN,
        "category": "agent",
        "releases": [release(VERSION, &zip, Some(ORIGINAL.module), None)]
    }]));
    install_source(&store, "custom", vec![], &catalog_bytes);
    let preview = verify_release(&registry, "custom", PLUGIN, VERSION, &zip).unwrap();
    assert_eq!(preview.archive_sha256.as_deref(), Some(ORIGINAL.archive));
    assert_eq!(preview.module_sha256.as_deref(), Some(ORIGINAL.module));
    assert_eq!(
        preview.verification_state,
        VerificationState::SignatureInvalid
    );
    assert_eq!(
        preview.signature_detail,
        "package_signature_requires_catalog_detached_signature"
    );
    let refusal = registry
        .approve(
            PLUGIN.to_owned(),
            approve_input(VERSION, &preview),
            "admin-a".to_owned(),
        )
        .unwrap_err();
    assert!(matches!(
        refusal.downcast::<Refusal>(),
        Ok(Refusal::NotInstallable)
    ));
    assert!(registry.list_installs().unwrap().is_empty());
    eprintln!("pinned-original-atomcode-admission-refused: detached publisher signature missing");
}

pub(super) fn embedded_task_archive(
    id: &str,
    version: &str,
    script: &[u8],
    signature: Option<Value>,
) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({
            "id": id,
            "version": version,
            "category": "scheduled_task",
            "target": "task-script",
            "entry": "script.js",
            "signature": signature,
        }),
    )
    .unwrap();
    zip.start_file("script.js", options).unwrap();
    zip.write_all(script).unwrap();
    zip.finish().unwrap().into_inner()
}

pub(super) fn embedded_task_script(id: &str, version: &str) -> Vec<u8> {
    let header = json!({
        "id": id,
        "version": version,
        "name": "Test-only future task",
        "defaultCron": "0 1 * * *",
        "defaultTimezone": "UTC",
        "permissions": {"domains": [], "notify": false, "captcha": false}
    });
    format!("/* @agent2api-task-plugin\r\n{header}\r\n*/\r\n// inert fixture\r\n").into_bytes()
}

pub(super) fn sign_embedded_task(id: &str, version: &str, module: &[u8]) -> Value {
    let digest = hex::encode(Sha256::digest(module));
    let message = format!("task-script-v1\n{id}\n{version}\n{digest}");
    json!({
        "algorithm": "ed25519",
        "key_id": "task-ci-key",
        "value": general_purpose::STANDARD.encode(key_pair().sign(message.as_bytes()).as_ref())
    })
}

fn signed_task_catalog_release(version: &str, archive: &[u8], module_sha: &str) -> Value {
    let mut value = release(version, archive, Some(module_sha), None);
    value["asset"]["target"] = json!("task-script");
    value
}

fn stage_task_format_source(
    registry: &Registry<'_>,
    source_id: &str,
    signature_format: Option<SourceSignatureFormat>,
    trusted_keys: Vec<TrustedKeyInput>,
    entries: Value,
) {
    let configured = registry
        .save_source(
            source_id.to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys,
                signature_format,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_refresh(
            source_id,
            RefreshInput {
                expected_revision: configured.revision,
            },
        )
        .unwrap();
    registry
        .record_refresh(target, &catalog(entries), "admin-a".to_owned())
        .unwrap();
}

#[test]
fn explicit_a2a_task_format_verifies_future_identity_without_a_fallback_or_auto_approval() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let id = format!("task-ci-{}", uuid::Uuid::new_v4().simple());
    let cases = [
        ("8.1.0", "verified_a2a_task_v1"),
        ("8.2.0", "a2a_task_missing_signature"),
        ("8.3.0", "a2a_task_unknown_key"),
        ("8.4.0", "a2a_task_bad_signature"),
        ("8.5.0", "a2a_task_signature_mixed_formats"),
    ];
    let mut bundles = Vec::new();
    let mut releases = Vec::new();
    for (version, detail) in cases {
        let script = embedded_task_script(&id, version);
        let mut signature = sign_embedded_task(&id, version, &script);
        if detail == "a2a_task_unknown_key" {
            signature["key_id"] = json!("untrusted-key");
        }
        if detail == "a2a_task_bad_signature" {
            signature = sign_embedded_task(&id, version, b"not the approved script");
        }
        let archive = embedded_task_archive(
            &id,
            version,
            &script,
            (detail != "a2a_task_missing_signature").then_some(signature),
        );
        let mut release =
            signed_task_catalog_release(version, &archive, &hex::encode(Sha256::digest(&script)));
        if detail == "a2a_task_signature_mixed_formats" {
            release["signature"] = signature_for(&archive, "task-ci-key", &key_pair());
        }
        releases.push(release);
        bundles.push((version, detail, archive));
    }
    let entries = json!([{"id": id, "category": "scheduled_task", "releases": releases}]);
    for (source_id, format) in [
        ("signed-task", Some(SourceSignatureFormat::A2aTaskV1)),
        ("detached", None),
    ] {
        stage_task_format_source(
            &registry,
            source_id,
            format,
            vec![public_key_input("task-ci-key")],
            entries.clone(),
        );
    }
    let changed_configuration = |format| {
        registry.save_source(
            "signed-task".to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys: vec![public_key_input("task-ci-key")],
                signature_format: format,
                expected_revision: 1,
            },
            "admin-a".to_owned(),
        )
    };
    assert!(changed_configuration(Some(SourceSignatureFormat::DetachedZipSha256)).is_err());

    for (version, detail, archive) in &bundles {
        let preview = verify_release(&registry, "signed-task", &id, version, archive).unwrap();
        assert_eq!(preview.signature_format, SourceSignatureFormat::A2aTaskV1);
        assert_eq!(preview.signature_detail, *detail);
        assert!(registry.list_installs().unwrap().is_empty());
        if *detail != "verified_a2a_task_v1" {
            assert_eq!(
                preview.verification_state,
                VerificationState::SignatureInvalid
            );
            assert!(registry
                .approve(
                    id.clone(),
                    approve_input(version, &preview),
                    "admin-a".to_owned()
                )
                .is_err());
        }
    }
    let (version, _, archive) = &bundles[0];
    let default_mode = verify_release(&registry, "detached", &id, version, archive).unwrap();
    assert_eq!(
        default_mode.verification_state,
        VerificationState::SignatureInvalid
    );
    assert_eq!(
        default_mode.signature_detail,
        "package_signature_requires_catalog_detached_signature"
    );
    let changed = verify_release(&registry, "signed-task", &id, version, &bundles[1].2).unwrap();
    assert_eq!(
        changed.verification_state,
        VerificationState::DigestMismatch
    );
    let preview = verify_release(&registry, "signed-task", &id, version, archive).unwrap();
    assert_eq!(preview.verification_state, VerificationState::Verified);
    assert_eq!(
        preview.module_digest_state,
        ModuleDigestState::MatchedCatalog
    );
    let mut approval = approve_input(version, &preview);
    approval.acknowledge_unsigned = false;
    let install = registry
        .approve(id.clone(), approval, "admin-a".to_owned())
        .unwrap();
    assert_eq!(install.state, PluginState::Approved);
    assert_eq!(install.active_version, None);
    let enabled = registry
        .enable(
            id,
            VersionActionInput {
                expected_revision: install.revision,
                version: (*version).to_owned(),
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(enabled.state, PluginState::Enabled);
    assert_eq!(
        enabled
            .versions
            .get(*version)
            .unwrap()
            .approval
            .signature_format,
        SourceSignatureFormat::A2aTaskV1
    );
}

#[test]
#[ignore = "read-only pinned publisher task fixture in hosted CI"]
fn pinned_official_status_watch_verifies_with_explicit_a2a_task_format() {
    const ID: &str = "agent2api-task-ai-status-watch";
    const VERSION: &str = "1.0.0";
    const ARCHIVE: &str = "06eb45d958cf3e5f67d464aa27e1fa91ea353d48582d191870d1a286d0149256";
    const MODULE: &str = "a40a225d578f8d2f79c7e747ae374c0b059ad3eaee491447b2a5c3ae9690c5c8";
    let archive = std::env::var_os("AIGX_TEST_PINNED_SIGNED_TASK_ZIP").unwrap();
    let mut bytes = Vec::new();
    use std::io::Read as _;
    std::fs::File::open(archive)
        .unwrap()
        .take(10_626)
        .read_to_end(&mut bytes)
        .unwrap();
    assert_eq!(bytes.len(), 10_625);
    assert_eq!(hex::encode(Sha256::digest(&bytes)), ARCHIVE);
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    stage_task_format_source(
        &registry,
        "official-task-fixture",
        Some(SourceSignatureFormat::A2aTaskV1),
        vec![TrustedKeyInput {
            key_id: "official-2026".to_owned(),
            public_key: "7cdac378ff9bf23b72ae1b686f19859b3c802c26eed13c699f7df39f027352d6"
                .to_owned(),
        }],
        json!([{
            "id": ID, "category": "scheduled_task",
            "releases": [signed_task_catalog_release(VERSION, &bytes, MODULE)],
        }]),
    );
    let preview = verify_release(&registry, "official-task-fixture", ID, VERSION, &bytes).unwrap();
    assert_eq!(preview.verification_state, VerificationState::Verified);
    assert_eq!(preview.signature_detail, "verified_a2a_task_v1");
    assert_eq!(preview.module_sha256.as_deref(), Some(MODULE));
    assert!(registry.list_installs().unwrap().is_empty());
    eprintln!("official-status-watch-a2a-task-verified runtime_authorized=false");
}

#[test]
fn a2a_task_mode_requires_keys_and_a_pinned_scheduled_task_before_fetch() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    assert!(registry
        .save_source(
            "no-keys".to_owned(),
            SourceInput {
                url: SOURCE_URL.to_owned(),
                trusted_keys: Vec::new(),
                signature_format: Some(SourceSignatureFormat::A2aTaskV1),
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .is_err());
    let id = "future-nontask";
    let version = "1.2.3";
    let archive = perform_zip(id, version, &[], &[]);
    stage_task_format_source(
        &registry,
        "scoped",
        Some(SourceSignatureFormat::A2aTaskV1),
        vec![public_key_input("task-ci-key")],
        json!([
            {"id": id, "category": "agent", "releases": [release(version, &archive, Some(&module_sha256()), None)]},
            {"id": "no-module-pin", "category": "scheduled_task", "releases": [{
                "version": "1.2.3",
                "asset": {"url": ASSET_URL, "size": 10, "sha256": "11".repeat(32), "target": "task-script"}
            }]}
        ]),
    );
    for plugin_id in [id, "no-module-pin"] {
        assert!(registry
            .prepare_verify(
                "scoped".to_owned(),
                VerifyInput {
                    plugin_id: plugin_id.to_owned(),
                    version: version.to_owned(),
                    expected_source_revision: 1,
                    expected_snapshot_revision: 1,
                },
            )
            .is_err());
    }
}

#[test]
fn updatable_requires_a_verified_same_source_candidate_and_is_independent_of_approval() {
    use super::updatable::UpdateStatus;

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let v1_zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    let v2_zip = perform_zip("fixture", "1.0.1", &["clock.v1"], &[]);
    let pair = key_pair();
    let catalog_bytes = catalog(json!([{
        "id": "fixture",
        "category": "agent",
        "releases": [
            release(
                "1.0.0",
                &v1_zip,
                Some(&module_sha256()),
                Some(signature_for(&v1_zip, "release-key", &pair)),
            ),
            release(
                "1.0.1",
                &v2_zip,
                Some(&module_sha256()),
                Some(signature_for(&v2_zip, "release-key", &pair)),
            ),
        ]
    }]));
    install_source(
        &store,
        "custom",
        vec![public_key_input("release-key")],
        &catalog_bytes,
    );
    let v1 = verify_release(&registry, "custom", "fixture", "1.0.0", &v1_zip).unwrap();
    assert_eq!(v1.verification_state, VerificationState::Verified);
    let approved = registry
        .approve(
            "fixture".to_owned(),
            approve_input("1.0.0", &v1),
            "admin-a".to_owned(),
        )
        .unwrap();
    let enabled = registry
        .enable(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();

    // The catalog already lists a newer release, but nothing verified it yet.
    let before = registry.list_installs_with_updates().unwrap();
    assert_eq!(before.len(), 1);
    assert!(!before[0].updatable);
    assert_eq!(before[0].update_status, "unverified_candidate");
    assert!(before[0].update.is_none());

    // Verify the candidate only; it is still unapproved.
    let v2 = verify_release(&registry, "custom", "fixture", "1.0.1", &v2_zip).unwrap();
    assert_eq!(v2.verification_state, VerificationState::Verified);
    let assessed = registry.plugin_update_assessments().unwrap();
    assert_eq!(assessed.len(), 1);
    assert_eq!(assessed[0].plugin_id, "fixture");
    assert_eq!(assessed[0].status, UpdateStatus::Updatable);
    let candidate = assessed[0].update.as_ref().unwrap();
    assert_eq!(candidate.current_version, "1.0.0");
    assert_eq!(candidate.candidate_version, "1.0.1");
    assert_eq!(candidate.source_id, "custom");
    assert!(!candidate.already_approved);
    let json = serde_json::to_value(registry.list_installs_with_updates().unwrap()).unwrap();
    assert_eq!(json[0]["plugin_id"], "fixture");
    assert_eq!(json[0]["state"], "enabled");
    assert_eq!(json[0]["updatable"], true);
    assert_eq!(json[0]["update_status"], "updatable");
    assert_eq!(json[0]["update"]["candidate_version"], "1.0.1");
    assert_eq!(json[0]["update"]["already_approved"], false);

    // Approving the candidate still leaves the enabled version on 1.0.0.
    let mut v2_approve = approve_input("1.0.1", &v2);
    v2_approve.expected_install_revision = enabled.revision;
    let approved_v2 = registry
        .approve("fixture".to_owned(), v2_approve, "admin-b".to_owned())
        .unwrap();
    let approved_only = registry.plugin_update_assessments().unwrap();
    assert_eq!(approved_only[0].status, UpdateStatus::Updatable);
    assert!(approved_only[0].update.as_ref().unwrap().already_approved);

    // Upgrading to the verified candidate clears the update.
    registry
        .upgrade(
            "fixture".to_owned(),
            VersionActionInput {
                version: "1.0.1".to_owned(),
                expected_revision: approved_v2.revision,
            },
            "admin-b".to_owned(),
        )
        .unwrap();
    let current = registry.plugin_update_assessments().unwrap();
    assert_eq!(current[0].status, UpdateStatus::UpToDate);
    assert!(current[0].update.is_none());
    assert_eq!(
        registry.list_installs().unwrap()[0]
            .active_version
            .as_deref(),
        Some("1.0.1")
    );
}

#[test]
fn list_installs_with_updates_aligns_each_install_with_its_own_assessment() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let pair = key_pair();
    let alpha_v1 = perform_zip("alpha", "1.0.0", &["clock.v1"], &[]);
    let alpha_v2 = perform_zip("alpha", "1.0.1", &["clock.v1"], &[]);
    let beta_v1 = perform_zip("beta", "2.0.0", &["clock.v1"], &[]);
    let catalog_bytes = catalog(json!([
        {
            "id": "alpha",
            "category": "agent",
            "releases": [
                release(
                    "1.0.0",
                    &alpha_v1,
                    Some(&module_sha256()),
                    Some(signature_for(&alpha_v1, "release-key", &pair)),
                ),
                release(
                    "1.0.1",
                    &alpha_v2,
                    Some(&module_sha256()),
                    Some(signature_for(&alpha_v2, "release-key", &pair)),
                ),
            ]
        },
        {
            "id": "beta",
            "category": "agent",
            "releases": [release(
                "2.0.0",
                &beta_v1,
                Some(&module_sha256()),
                Some(signature_for(&beta_v1, "release-key", &pair)),
            )]
        }
    ]));
    install_source(
        &store,
        "custom",
        vec![public_key_input("release-key")],
        &catalog_bytes,
    );
    for (id, version, zip) in [("alpha", "1.0.0", &alpha_v1), ("beta", "2.0.0", &beta_v1)] {
        let preview = verify_release(&registry, "custom", id, version, zip).unwrap();
        let approved = registry
            .approve(
                id.to_owned(),
                approve_input(version, &preview),
                "admin-a".to_owned(),
            )
            .unwrap();
        registry
            .enable(
                id.to_owned(),
                VersionActionInput {
                    version: version.to_owned(),
                    expected_revision: approved.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
    }
    let alpha_candidate = verify_release(&registry, "custom", "alpha", "1.0.1", &alpha_v2).unwrap();
    assert_eq!(
        alpha_candidate.verification_state,
        VerificationState::Verified
    );
    let views = registry.list_installs_with_updates().unwrap();
    assert_eq!(
        views
            .iter()
            .map(|view| view.install.plugin_id.as_str())
            .collect::<Vec<_>>(),
        vec!["alpha", "beta"]
    );
    assert!(views[0].updatable);
    assert_eq!(views[0].update_status, "updatable");
    let update = views[0].update.as_ref().unwrap();
    assert_eq!(update.candidate_version, "1.0.1");
    assert_eq!(update.source_id, "custom");
    assert!(!views[1].updatable);
    assert_eq!(views[1].update_status, "up_to_date");
    assert!(views[1].update.is_none());
    let assessed = registry.plugin_update_assessments().unwrap();
    assert_eq!(assessed.len(), views.len());
    for (view, assessment) in views.iter().zip(assessed) {
        assert_eq!(view.install.plugin_id, assessment.plugin_id);
        assert_eq!(view.updatable, assessment.update.is_some());
        assert_eq!(view.update, assessment.update);
    }
}

const OFFICIAL_FEED_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json";
const COMMUNITY_V2_FEED_URL: &str =
    "https://cdn.agent2api.dev/agent2api/feeds/plugins/community-plugins.json";

fn feed_zip(id: &str, version: &str, requires: &[&str], origins: &[&str], signed: bool) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", options).unwrap();
    let mut pack = json!({
        "id": id,
        "version": version,
        "protocol": 1,
        "providers": [{"id": "fixture"}],
        "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
    });
    if signed {
        pack["signature"] = json!({
            "algorithm": "ed25519",
            "keyId": "official-2026",
            "value": general_purpose::STANDARD.encode([3_u8; 64]),
            "target": "wasm32-unknown-unknown"
        });
    }
    serde_json::to_writer(&mut zip, &pack).unwrap();
    zip.start_file("wasm.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({"abi": 1, "requires": requires, "origins": origins}),
    )
    .unwrap();
    zip.start_file("fixture.wasm", options).unwrap();
    zip.write_all(MODULE).unwrap();
    zip.finish().unwrap().into_inner()
}

fn official_feed_payload(revision: u64, plugins: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"schema": 1, "revision": revision, "plugins": plugins})).unwrap()
}

fn web_feed_zip(id: &str, version: &str) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({
            "id": id,
            "version": version,
            "protocol": 1,
            "provider_category": "web",
            "providers": [{"id": "fixture"}],
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        }),
    )
    .unwrap();
    zip.start_file("wasm.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({"abi": 1, "requires": ["clock.v1"], "origins": ["https://example.test"]}),
    )
    .unwrap();
    zip.start_file("fixture.wasm", options).unwrap();
    zip.write_all(MODULE).unwrap();
    zip.finish().unwrap().into_inner()
}

fn official_feed_release(id: &str, version: &str, zip: &[u8], category: &str) -> Value {
    let tag = format!("v{version}");
    let target = if category == "scheduled_task" {
        "task-script"
    } else {
        "wasm32-unknown-unknown"
    };
    let name = format!("{id}-{version}-{target}.zip");
    json!({
        "tag_name": tag,
        "name": tag,
        "draft": false,
        "prerelease": false,
        "assets": [{
            "name": name,
            "size": zip.len(),
            "digest": format!("sha256:{}", hex::encode(Sha256::digest(zip))),
            "browser_download_url": format!("https://agent2api.dev/downloads/plugins/{id}/{tag}/{name}")
        }]
    })
}

fn official_feed_plugin(id: &str, category: &str, releases: Vec<Value>) -> Value {
    json!({
        "id": id,
        "name": "Fixture Feed",
        "category": category,
        "protocol": 1,
        "requireSigned": true,
        "releases": releases
    })
}

fn community_feed_payload(last_synced: u64, plugins: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "schemaVersion": 2,
        "lastSyncedAt": last_synced,
        "enabled": true,
        "plugins": plugins
    }))
    .unwrap()
}

fn community_feed_plugin(id: &str, version: &str, zip: &[u8]) -> Value {
    let tag = format!("v{version}");
    let name = format!("{id}-{version}-wasm32-unknown-unknown.zip");
    let asset = json!({
        "name": name,
        "target": "wasm32-unknown-unknown",
        "url": format!(
            "https://agent2api.dev/api/plugins/community-plugins/download?repo=owner%2F{id}&tag={tag}&asset={name}"
        ),
        "size": zip.len(),
        "sha256": hex::encode(Sha256::digest(zip))
    });
    json!({
        "id": id,
        "name": "Community Fixture",
        "category": "agent",
        "protocol": 1,
        "abi": 1,
        "version": version,
        "tag": tag,
        "prerelease": false,
        "asset": asset.clone(),
        "releases": [{"version": version, "tag": tag, "prerelease": false, "asset": asset}]
    })
}

#[test]
fn default_sources_seed_once_and_respect_admin_changes() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();

    assert!(registry.ensure_default_sources().unwrap());
    let sources = registry.list_sources().unwrap();
    let ids: Vec<&str> = sources.iter().map(|source| source.id.as_str()).collect();
    assert_eq!(ids, vec!["a2a-community", "a2a-official"]);
    let official = sources.iter().find(|s| s.id == "a2a-official").unwrap();
    assert_eq!(official.url, OFFICIAL_FEED_URL);
    assert_eq!(
        official.signature_format,
        SourceSignatureFormat::DetachedZipSha256
    );
    assert!(official.trusted_keys.is_empty());
    assert!(official.snapshot.is_none());
    assert!(default_source_needs_refresh(official));
    let community = sources.iter().find(|s| s.id == "a2a-community").unwrap();
    assert_eq!(community.url, COMMUNITY_V2_FEED_URL);
    assert!(community.trusted_keys.is_empty());
    assert!(store
        .get::<super::DefaultSourcesMarker>(DEFAULT_SOURCES_MARKER_KEY)
        .unwrap()
        .is_some());

    // Repeated calls and a fresh registry (process restart) never duplicate.
    assert!(!registry.ensure_default_sources().unwrap());
    let reopened = Registry::new(&store).unwrap();
    assert!(!reopened.ensure_default_sources().unwrap());
    assert_eq!(reopened.list_sources().unwrap().len(), 2);

    // Deleting the defaults as an administrator is permanent.
    for id in ["a2a-official", "a2a-community"] {
        let view = reopened
            .list_sources()
            .unwrap()
            .into_iter()
            .find(|source| source.id == id)
            .unwrap();
        reopened
            .remove_source(
                id.to_owned(),
                RevisionInput {
                    expected_revision: view.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
    }
    assert!(reopened.list_sources().unwrap().is_empty());
    assert!(!reopened.ensure_default_sources().unwrap());
    assert!(reopened.list_sources().unwrap().is_empty());
}

#[test]
fn default_sources_supplement_without_overwriting_admin_sources() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    registry
        .save_source(
            "custom".to_owned(),
            SourceInput {
                url: "https://plugins.example.test/custom.json".to_owned(),
                trusted_keys: Vec::new(),
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert!(registry.ensure_default_sources().unwrap());
    let ids: Vec<String> = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .map(|source| source.id)
        .collect();
    assert_eq!(ids, vec!["a2a-community", "a2a-official", "custom"]);

    // A default URL already configured under another id is not duplicated, and
    // an existing source with a default id keeps the administrator's URL.
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    registry
        .save_source(
            "custom".to_owned(),
            SourceInput {
                url: OFFICIAL_FEED_URL.to_owned(),
                trusted_keys: Vec::new(),
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    registry
        .save_source(
            "a2a-community".to_owned(),
            SourceInput {
                url: "https://plugins.example.test/other.json".to_owned(),
                trusted_keys: Vec::new(),
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert!(registry.ensure_default_sources().unwrap());
    let sources = registry.list_sources().unwrap();
    assert_eq!(sources.len(), 2);
    assert!(sources.iter().all(|s| s.id != "a2a-official"));
    let community = sources.iter().find(|s| s.id == "a2a-community").unwrap();
    assert_eq!(community.url, "https://plugins.example.test/other.json");
    assert_eq!(community.revision, 1);
    assert!(!registry.ensure_default_sources().unwrap());
}

#[test]
fn default_feed_sources_refresh_records_discovery_without_faking_failures() {
    use super::upstream_catalog::{DiscoveryStatus, FeedKind};

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    registry.ensure_default_sources().unwrap();

    let official = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "a2a-official")
        .unwrap();
    let official_target = registry
        .prepare_refresh(
            "a2a-official",
            RefreshInput {
                expected_revision: official.revision,
            },
        )
        .unwrap();
    // Default sources use detached SHA-256 signatures, never task custody.
    assert!(!official_target.needs_official_task_transport());

    // A malformed refresh fails and leaves no snapshot behind.
    let err = registry
        .record_refresh(official_target.clone(), b"not json", "admin-a".to_owned())
        .unwrap_err();
    assert!(matches!(
        err.downcast_ref::<Refusal>(),
        Some(Refusal::InvalidCatalog)
    ));
    let still_missing = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "a2a-official")
        .unwrap();
    assert!(still_missing.snapshot.is_none());
    assert!(default_source_needs_refresh(&still_missing));

    let agent_zip = feed_zip(
        "fixture-agent",
        "1.0.0",
        &["clock.v1"],
        &["https://example.test"],
        true,
    );
    let web_zip = web_feed_zip("fixture-web", "1.0.0");
    let collector_zip = collector_zip("fixture-collector", "1.0.0", &["collector.fs.v1"], 1);
    let task_bytes = b"task-fixture".to_vec();
    let payload = official_feed_payload(
        3173,
        json!([
            official_feed_plugin(
                "fixture-agent",
                "agent",
                vec![official_feed_release(
                    "fixture-agent",
                    "1.0.0",
                    &agent_zip,
                    "agent"
                )]
            ),
            official_feed_plugin(
                "fixture-web",
                "web",
                vec![official_feed_release(
                    "fixture-web",
                    "1.0.0",
                    &web_zip,
                    "web"
                )]
            ),
            official_feed_plugin(
                "fixture-task",
                "scheduled_task",
                vec![official_feed_release(
                    "fixture-task",
                    "1.0.0",
                    &task_bytes,
                    "scheduled_task"
                )]
            ),
            official_feed_plugin(
                "fixture-collector",
                "local_collector",
                vec![official_feed_release(
                    "fixture-collector",
                    "1.0.0",
                    &collector_zip,
                    "local_collector"
                )]
            )
        ]),
    );
    let refreshed = registry
        .record_refresh(official_target, &payload, "admin-a".to_owned())
        .unwrap();
    assert!(!default_source_needs_refresh(&refreshed));
    let snapshot = refreshed.snapshot.unwrap();
    assert!(snapshot.entries.is_empty());
    assert!(!snapshot.official_task_transport);
    let discovery = snapshot.upstream_discovery.as_ref().unwrap();
    assert_eq!(discovery.feed_kind, FeedKind::Official);
    assert_eq!(discovery.reported_revision, Some(3173));
    assert_eq!(discovery.packages.len(), 4);
    let mut families: Vec<&str> = discovery
        .packages
        .iter()
        .map(|package| package.family.as_str())
        .collect();
    families.sort_unstable();
    assert_eq!(
        families,
        vec!["agent", "local_collector", "scheduled_task", "web"]
    );
    assert!(discovery
        .packages
        .iter()
        .all(|package| package.status == DiscoveryStatus::ListedOnly));

    let community = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "a2a-community")
        .unwrap();
    let community_target = registry
        .prepare_refresh(
            "a2a-community",
            RefreshInput {
                expected_revision: community.revision,
            },
        )
        .unwrap();
    assert!(!community_target.needs_official_task_transport());
    let community_zip = feed_zip("comm-fixture", "0.2.0", &["clock.v1"], &[], false);
    let community_payload = community_feed_payload(
        1_797_784_234_665,
        json!([community_feed_plugin(
            "comm-fixture",
            "0.2.0",
            &community_zip
        )]),
    );
    let refreshed = registry
        .record_refresh(community_target, &community_payload, "admin-a".to_owned())
        .unwrap();
    let snapshot = refreshed.snapshot.unwrap();
    let discovery = snapshot.upstream_discovery.as_ref().unwrap();
    assert_eq!(discovery.feed_kind, FeedKind::CommunityNativeV2);
    assert_eq!(discovery.packages.len(), 1);
    assert_eq!(discovery.packages[0].family, "agent");
    assert_eq!(discovery.packages[0].status, DiscoveryStatus::ListedOnly);
}

#[test]
fn catalog_names_include_upstream_discovery_packages_with_entries_priority() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    registry.ensure_default_sources().unwrap();

    // Production official feed shape: snapshot.entries is empty and package
    // display names live in upstream_discovery.packages.
    let official = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "a2a-official")
        .unwrap();
    let official_target = registry
        .prepare_refresh(
            "a2a-official",
            RefreshInput {
                expected_revision: official.revision,
            },
        )
        .unwrap();
    let agent_zip = feed_zip(
        "fixture-agent",
        "1.0.0",
        &["clock.v1"],
        &["https://example.test"],
        true,
    );
    let web_zip = web_feed_zip("fixture-web", "1.0.0");
    let payload = official_feed_payload(
        3174,
        json!([
            official_feed_plugin(
                "fixture-agent",
                "agent",
                vec![official_feed_release(
                    "fixture-agent",
                    "1.0.0",
                    &agent_zip,
                    "agent"
                )]
            ),
            official_feed_plugin(
                "fixture-web",
                "web",
                vec![official_feed_release(
                    "fixture-web",
                    "1.0.0",
                    &web_zip,
                    "web"
                )]
            )
        ]),
    );
    registry
        .record_refresh(official_target, &payload, "admin-a".to_owned())
        .unwrap();
    // Confirm the fixture really is the production shape (entries empty).
    let source = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "a2a-official")
        .unwrap();
    assert!(source.snapshot.as_ref().unwrap().entries.is_empty());
    let names = registry.catalog_names().unwrap();
    assert_eq!(
        names.get("fixture-agent").map(String::as_str),
        Some("Fixture Feed")
    );
    assert_eq!(
        names.get("fixture-web").map(String::as_str),
        Some("Fixture Feed")
    );

    // A signed catalog entry with the same id wins over discovery package
    // names, while discovery-only ids are still merged in.
    let zip = perform_zip("fixture", "1.0.0", &["clock.v1"], &[]);
    install_source(
        &store,
        "signed-source",
        vec![],
        &catalog(json!([{
            "id": "fixture-agent",
            "category": "agent",
            "name": "Entries Name",
            "releases": [release("1.0.0", &zip, Some(&module_sha256()), None)]
        }])),
    );
    let merged = Registry::new(&store).unwrap().catalog_names().unwrap();
    assert_eq!(
        merged.get("fixture-agent").map(String::as_str),
        Some("Entries Name")
    );
    assert_eq!(
        merged.get("fixture-web").map(String::as_str),
        Some("Fixture Feed")
    );
}

#[test]
fn official_feed_discovery_verifies_web_and_local_collector_and_refuses_task_custody() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    registry.ensure_default_sources().unwrap();
    let official = registry
        .list_sources()
        .unwrap()
        .into_iter()
        .find(|source| source.id == "a2a-official")
        .unwrap();

    let web_zip = web_feed_zip("fixture-web", "1.0.0");
    let collector_archive = collector_zip("fixture-collector", "1.0.0", &["collector.fs.v1"], 1);
    let task_bytes = b"task-fixture".to_vec();
    let payload = official_feed_payload(
        3173,
        json!([
            official_feed_plugin(
                "fixture-web",
                "web",
                vec![official_feed_release(
                    "fixture-web",
                    "1.0.0",
                    &web_zip,
                    "web"
                )]
            ),
            official_feed_plugin(
                "fixture-collector",
                "local_collector",
                vec![official_feed_release(
                    "fixture-collector",
                    "1.0.0",
                    &collector_archive,
                    "local_collector"
                )]
            ),
            official_feed_plugin(
                "fixture-task",
                "scheduled_task",
                vec![official_feed_release(
                    "fixture-task",
                    "1.0.0",
                    &task_bytes,
                    "scheduled_task"
                )]
            )
        ]),
    );
    let target = registry
        .prepare_refresh(
            "a2a-official",
            RefreshInput {
                expected_revision: official.revision,
            },
        )
        .unwrap();
    let snapshot = registry
        .record_refresh(target, &payload, "admin-a".to_owned())
        .unwrap()
        .snapshot
        .unwrap();

    for (plugin_id, version, archive, package_kind) in [
        ("fixture-web", "1.0.0", &web_zip, "provider_wasm"),
        (
            "fixture-collector",
            "1.0.0",
            &collector_archive,
            "local_collector",
        ),
    ] {
        let target = registry
            .prepare_verify(
                "a2a-official".to_owned(),
                VerifyInput {
                    plugin_id: plugin_id.to_owned(),
                    version: version.to_owned(),
                    expected_source_revision: official.revision,
                    expected_snapshot_revision: snapshot.revision,
                },
            )
            .unwrap();
        assert!(target.is_feed_candidate());
        let preview = registry
            .record_verify(target, archive, "admin-a".to_owned())
            .unwrap();
        assert_eq!(preview.package_kind, package_kind);
        assert_eq!(preview.verification_state, VerificationState::Unsigned);
        assert_eq!(preview.signature_state, SignatureState::Unsigned);
        assert!(preview.installable());
        let mut input = approve_input(version, &preview);
        input.acknowledge_unsigned = false;
        let err = registry
            .approve(plugin_id.to_owned(), input, "admin-a".to_owned())
            .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<Refusal>(),
            Some(Refusal::UnsignedNotAcknowledged)
        ));
        let approved = registry
            .approve(
                plugin_id.to_owned(),
                approve_input(version, &preview),
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(approved.state, PluginState::Approved);
    }

    let err = registry
        .prepare_verify(
            "a2a-official".to_owned(),
            VerifyInput {
                plugin_id: "fixture-task".to_owned(),
                version: "1.0.0".to_owned(),
                expected_source_revision: official.revision,
                expected_snapshot_revision: snapshot.revision,
            },
        )
        .err()
        .expect("scheduled task feed candidate must require custody");
    assert!(matches!(
        err.downcast_ref::<Refusal>(),
        Some(Refusal::FeedCustodyRequired)
    ));
}

#[test]
fn official_feed_discovery_installs_as_unsigned_with_explicit_acknowledgement() {
    use super::upstream_catalog::FeedKind;

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let zip = feed_zip(
        "fixture-feed",
        "1.0.0",
        &["clock.v1"],
        &["https://example.test"],
        true,
    );
    let payload = official_feed_payload(
        7,
        json!([official_feed_plugin(
            "fixture-feed",
            "agent",
            vec![official_feed_release(
                "fixture-feed",
                "1.0.0",
                &zip,
                "agent"
            )]
        )]),
    );
    let source = registry
        .save_source(
            "official".to_owned(),
            SourceInput {
                url: OFFICIAL_FEED_URL.to_owned(),
                trusted_keys: Vec::new(),
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_refresh(
            "official",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let refreshed = registry
        .record_refresh(target, &payload, "admin-a".to_owned())
        .unwrap();
    let snapshot = refreshed.snapshot.unwrap();
    assert!(snapshot.entries.is_empty());
    assert_eq!(
        snapshot.upstream_discovery.as_ref().unwrap().feed_kind,
        FeedKind::Official
    );

    let target = registry
        .prepare_verify(
            "official".to_owned(),
            VerifyInput {
                plugin_id: "fixture-feed".to_owned(),
                version: "1.0.0".to_owned(),
                expected_source_revision: source.revision,
                expected_snapshot_revision: snapshot.revision,
            },
        )
        .unwrap();
    assert!(target.is_feed_candidate());
    assert_eq!(
        target.asset_url(),
        "https://agent2api.dev/downloads/plugins/fixture-feed/v1.0.0/fixture-feed-1.0.0-wasm32-unknown-unknown.zip"
    );
    let preview = registry
        .record_verify(target, &zip, "admin-a".to_owned())
        .unwrap();
    assert!(preview.feed_candidate);
    assert_eq!(preview.verification_state, VerificationState::Unsigned);
    assert_eq!(preview.signature_state, SignatureState::Unsigned);
    assert_eq!(
        preview.signature_detail,
        "feed_embedded_signature_unverified"
    );
    assert_eq!(preview.digest_state, DigestState::Matched);
    assert_eq!(
        preview.module_digest_state,
        ModuleDigestState::ComputedBinding
    );
    assert!(preview.permissions.is_some());

    let mut input = approve_input("1.0.0", &preview);
    assert_eq!(input.source_id, "official");
    input.acknowledge_unsigned = false;
    let err = registry
        .approve("fixture-feed".to_owned(), input, "admin-a".to_owned())
        .unwrap_err();
    assert!(matches!(
        err.downcast_ref::<Refusal>(),
        Some(Refusal::UnsignedNotAcknowledged)
    ));

    let approved = registry
        .approve(
            "fixture-feed".to_owned(),
            approve_input("1.0.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(approved.state, PluginState::Approved);
    let record = approved.versions.get("1.0.0").unwrap();
    assert_eq!(
        record.signature_format,
        SourceSignatureFormat::DetachedZipSha256
    );
    assert_eq!(record.signature_state, SignatureState::Unsigned);
    assert_eq!(record.verification_state, VerificationState::Unsigned);
    assert_eq!(record.approval.signature_state, SignatureState::Unsigned);
    let enabled = registry
        .enable(
            "fixture-feed".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(enabled.state, PluginState::Enabled);
    assert!(enabled.versions.get("1.0.0").unwrap().installed);
    let views = registry.list_installs_with_updates().unwrap();
    assert_eq!(views.len(), 1);
    assert!(!views[0].updatable);
    assert_eq!(views[0].update_status, "up_to_date");
}

#[test]
fn community_feed_asset_url_is_captured_and_approval_requires_acknowledgement() {
    use super::upstream_catalog::FeedKind;

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let zip = feed_zip("comm-fixture", "0.2.0", &["clock.v1"], &[], false);
    let payload = community_feed_payload(
        1_797_784_234_665,
        json!([community_feed_plugin("comm-fixture", "0.2.0", &zip)]),
    );
    let source = registry
        .save_source(
            "community".to_owned(),
            SourceInput {
                url: COMMUNITY_V2_FEED_URL.to_owned(),
                trusted_keys: Vec::new(),
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_refresh(
            "community",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let snapshot = registry
        .record_refresh(target, &payload, "admin-a".to_owned())
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(
        snapshot.upstream_discovery.as_ref().unwrap().feed_kind,
        FeedKind::CommunityNativeV2
    );
    let expected_url = "https://agent2api.dev/api/plugins/community-plugins/download?repo=owner%2Fcomm-fixture&tag=v0.2.0&asset=comm-fixture-0.2.0-wasm32-unknown-unknown.zip";
    let artifact = snapshot.upstream_discovery.as_ref().unwrap().packages[0].releases[0]
        .artifact
        .as_ref()
        .unwrap();
    assert_eq!(artifact.asset_url.as_deref(), Some(expected_url));
    let target = registry
        .prepare_verify(
            "community".to_owned(),
            VerifyInput {
                plugin_id: "comm-fixture".to_owned(),
                version: "0.2.0".to_owned(),
                expected_source_revision: source.revision,
                expected_snapshot_revision: snapshot.revision,
            },
        )
        .unwrap();
    assert_eq!(target.asset_url(), expected_url);
    let preview = registry
        .record_verify(target, &zip, "admin-a".to_owned())
        .unwrap();
    assert!(preview.feed_candidate);
    assert_eq!(preview.verification_state, VerificationState::Unsigned);
    assert_eq!(preview.signature_detail, "feed_digest_only");
    let mut input = approve_input("0.2.0", &preview);
    input.acknowledge_unsigned = false;
    let err = registry
        .approve("comm-fixture".to_owned(), input, "admin-a".to_owned())
        .unwrap_err();
    assert!(matches!(
        err.downcast_ref::<Refusal>(),
        Some(Refusal::UnsignedNotAcknowledged)
    ));
    let approved = registry
        .approve(
            "comm-fixture".to_owned(),
            approve_input("0.2.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(
        approved.versions["0.2.0"].signature_detail,
        "feed_digest_only"
    );
}

#[test]
fn feed_discovery_target_refuses_custody_duplicates_stale_meta_and_disabled_rows() {
    use super::upstream_catalog::{
        DiscoveredPackage, DiscoveredRelease, DiscoveryArtifact, DiscoveryStatus, FeedKind,
        UpstreamDiscovery,
    };

    fn release(version: &str, asset_url: Option<&str>) -> DiscoveredRelease {
        DiscoveredRelease {
            release_ref: format!("v{version}"),
            prerelease: false,
            official_task_delivery: false,
            artifact: Some(DiscoveryArtifact {
                version: version.to_owned(),
                target: "wasm32-unknown-unknown".to_owned(),
                sha256: hex::encode([5_u8; 32]),
                size: 10,
                asset_url: asset_url.map(str::to_owned),
            }),
            notes: None,
            page: None,
            published_at: None,
        }
    }
    fn snapshot(
        family: &str,
        status: DiscoveryStatus,
        releases: Vec<DiscoveredRelease>,
    ) -> Snapshot {
        Snapshot {
            revision: 1,
            source_revision: 1,
            catalog_sha256: hex::encode([9_u8; 32]),
            fetched_at_utc_ms: 1,
            schema_version: 2,
            entries: Vec::new(),
            omitted_entries: 0,
            upstream_discovery: Some(UpstreamDiscovery {
                feed_kind: FeedKind::CommunityNativeV2,
                reported_revision: Some(1),
                packages: vec![DiscoveredPackage {
                    id: "fixture-feed".to_owned(),
                    name: "Fixture".to_owned(),
                    family: family.to_owned(),
                    enabled: status != DiscoveryStatus::UpstreamDisabled,
                    require_signed: None,
                    status,
                    releases,
                    description: None,
                    repository: None,
                    homepage: None,
                    downloads: None,
                    stars: None,
                    providers: Vec::new(),
                    funding: Vec::new(),
                }],
            }),
            official_task_transport: false,
        }
    }
    let source = SourceConfig {
        id: "feed".to_owned(),
        url: COMMUNITY_V2_FEED_URL.to_owned(),
        revision: 1,
        trusted_keys: Vec::new(),
        signature_format: SourceSignatureFormat::DetachedZipSha256,
    };
    let lookup = |snapshot: &Snapshot, version: &str| -> Result<(), anyhow::Error> {
        lookup_discovery_target("feed", &source, snapshot, "fixture-feed", version, 1, 1)
            .map(|_| ())
    };

    let old_snapshot = snapshot(
        "agent",
        DiscoveryStatus::ListedOnly,
        vec![release("0.2.0", None)],
    );
    assert!(matches!(
        lookup(&old_snapshot, "0.2.0")
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(Refusal::FeedRefreshRequired)
    ));

    let task = snapshot(
        "scheduled_task",
        DiscoveryStatus::ListedOnly,
        vec![release("0.2.0", Some("https://agent2api.dev/api/plugins/community-plugins/download?repo=a&tag=v0.2.0&asset=b"))],
    );
    assert!(matches!(
        lookup(&task, "0.2.0")
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(Refusal::FeedCustodyRequired)
    ));

    let duplicate = snapshot(
        "agent",
        DiscoveryStatus::ListedOnly,
        vec![
            release("0.2.0", Some("https://agent2api.dev/api/plugins/community-plugins/download?repo=a&tag=v0.2.0&asset=b")),
            release("0.2.0", Some("https://agent2api.dev/api/plugins/community-plugins/download?repo=a&tag=v0.2.0&asset=b")),
        ],
    );
    assert!(matches!(
        lookup(&duplicate, "0.2.0")
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(Refusal::VersionEvidenceConflict)
    ));

    let disabled = snapshot(
        "agent",
        DiscoveryStatus::UpstreamDisabled,
        vec![release("0.2.0", Some("https://agent2api.dev/api/plugins/community-plugins/download?repo=a&tag=v0.2.0&asset=b"))],
    );
    assert!(matches!(
        lookup(&disabled, "0.2.0")
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(Refusal::ReleaseNotFound)
    ));
}

#[test]
fn feed_install_updatable_tracks_newer_discovery_preview_and_approval() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let v1 = feed_zip("fixture-feed", "1.0.0", &["clock.v1"], &[], true);
    let v2 = feed_zip("fixture-feed", "1.0.1", &["clock.v1"], &[], true);
    let first_payload = official_feed_payload(
        10,
        json!([official_feed_plugin(
            "fixture-feed",
            "agent",
            vec![official_feed_release("fixture-feed", "1.0.0", &v1, "agent")]
        )]),
    );
    let source = registry
        .save_source(
            "official".to_owned(),
            SourceInput {
                url: OFFICIAL_FEED_URL.to_owned(),
                trusted_keys: Vec::new(),
                signature_format: None,
                expected_revision: 0,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_refresh(
            "official",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let snapshot = registry
        .record_refresh(target, &first_payload, "admin-a".to_owned())
        .unwrap()
        .snapshot
        .unwrap();
    let verify = |version: &str, zip: &[u8], snapshot_revision: u64| {
        let target = registry
            .prepare_verify(
                "official".to_owned(),
                VerifyInput {
                    plugin_id: "fixture-feed".to_owned(),
                    version: version.to_owned(),
                    expected_source_revision: source.revision,
                    expected_snapshot_revision: snapshot_revision,
                },
            )
            .unwrap();
        registry
            .record_verify(target, zip, "admin-a".to_owned())
            .unwrap()
    };
    let preview = verify("1.0.0", &v1, snapshot.revision);
    let approved = registry
        .approve(
            "fixture-feed".to_owned(),
            approve_input("1.0.0", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    registry
        .enable(
            "fixture-feed".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();

    let second_payload = official_feed_payload(
        11,
        json!([official_feed_plugin(
            "fixture-feed",
            "agent",
            vec![
                official_feed_release("fixture-feed", "1.0.0", &v1, "agent"),
                official_feed_release("fixture-feed", "1.0.1", &v2, "agent")
            ]
        )]),
    );
    let target = registry
        .prepare_refresh(
            "official",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let second = registry
        .record_refresh(target, &second_payload, "admin-a".to_owned())
        .unwrap()
        .snapshot
        .unwrap();

    let before = registry.list_installs_with_updates().unwrap();
    assert!(!before[0].updatable);
    assert_eq!(before[0].update_status, "unverified_candidate");

    let candidate = verify("1.0.1", &v2, second.revision);
    let assessed = registry.plugin_update_assessments().unwrap();
    assert_eq!(assessed[0].status.as_str(), "updatable");
    let update = assessed[0].update.as_ref().unwrap();
    assert_eq!(update.candidate_version, "1.0.1");
    assert_eq!(update.archive_bytes, v2.len() as u64);
    assert!(!update.already_approved);

    let mut input = approve_input("1.0.1", &candidate);
    input.expected_install_revision = before[0].install.revision;
    let approved = registry
        .approve("fixture-feed".to_owned(), input, "admin-a".to_owned())
        .unwrap();
    assert!(
        registry.plugin_update_assessments().unwrap()[0]
            .update
            .as_ref()
            .unwrap()
            .already_approved
    );
    registry
        .upgrade(
            "fixture-feed".to_owned(),
            VersionActionInput {
                version: "1.0.1".to_owned(),
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    let after = registry.list_installs_with_updates().unwrap();
    assert!(!after[0].updatable);
    assert_eq!(after[0].update_status, "up_to_date");
    assert_eq!(after[0].install.active_version.as_deref(), Some("1.0.1"));
}

fn perform_zip_with_wasm(id: &str, version: &str, wasm: Value) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({
            "id": id,
            "version": version,
            "protocol": 1,
            "providers": [{"id": "fixture"}],
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        }),
    )
    .unwrap();
    zip.start_file("wasm.json", options).unwrap();
    serde_json::to_writer(&mut zip, &wasm).unwrap();
    zip.start_file("fixture.wasm", options).unwrap();
    zip.write_all(MODULE).unwrap();
    zip.finish().unwrap().into_inner()
}

fn task_script_with_header(header: Value) -> Vec<u8> {
    format!("/* @agent2api-task-plugin\n{header}\n*/\n// inert fixture\n").into_bytes()
}

fn collector_zip(id: &str, version: &str, requires: &[&str], roots: usize) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", options).unwrap();
    serde_json::to_writer(
        &mut zip,
        &json!({
            "id": id,
            "version": version,
            "category": "local_collector",
            "protocol": 1,
            "collector": {"id": "fixture-collector", "name": "Fixture Collector"},
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        }),
    )
    .unwrap();
    zip.start_file("wasm.json", options).unwrap();
    let allowed_roots = (0..roots)
        .map(|index| {
            json!({
                "base": "home",
                "rel": format!(".fixture{index}"),
                "kind": "desktop",
                "label": "Fixture"
            })
        })
        .collect::<Vec<_>>();
    serde_json::to_writer(
        &mut zip,
        &json!({"abi": 1, "requires": requires, "allowed_roots": allowed_roots}),
    )
    .unwrap();
    zip.start_file("fixture.wasm", options).unwrap();
    zip.write_all(MODULE).unwrap();
    zip.finish().unwrap().into_inner()
}

#[test]
fn verify_rejects_provider_manifests_the_runner_policy_refuses() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let unknown_capability = perform_zip("fixture", "1.0.0", &["unknown.capability.v1"], &[]);
    let unknown_field = perform_zip_with_wasm(
        "fixture",
        "1.0.1",
        json!({"abi": 1, "requires": ["clock.v1"], "origins": [], "unknown_field": true}),
    );
    let zero_memory = perform_zip_with_wasm(
        "fixture",
        "1.0.2",
        json!({"abi": 1, "requires": ["clock.v1"], "origins": [], "memory_mib": 0}),
    );
    install_source(
        &store,
        "custom",
        vec![],
        &catalog(json!([{
            "id": "fixture",
            "category": "agent",
            "releases": [
                release("1.0.0", &unknown_capability, Some(&module_sha256()), None),
                release("1.0.1", &unknown_field, Some(&module_sha256()), None),
                release("1.0.2", &zero_memory, Some(&module_sha256()), None),
            ]
        }])),
    );
    for (version, zip) in [
        ("1.0.0", &unknown_capability),
        ("1.0.1", &unknown_field),
        ("1.0.2", &zero_memory),
    ] {
        let preview = verify_release(&registry, "custom", "fixture", version, zip).unwrap();
        assert_eq!(
            preview.verification_state,
            VerificationState::LayoutRejected,
            "{version}"
        );
        assert_eq!(preview.signature_state, SignatureState::NotChecked);
        assert_eq!(
            preview.layout_findings,
            vec!["runtime_provider_policy_rejected"]
        );
        assert!(!preview.installable());
        let err = registry
            .approve(
                "fixture".to_owned(),
                approve_input(version, &preview),
                "admin-a".to_owned(),
            )
            .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<Refusal>(),
            Some(Refusal::NotInstallable)
        ));
    }
}

#[test]
fn verify_rejects_scheduled_task_headers_the_runner_task_parser_refuses() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let long_version = format!("1.0.0-{}", "a".repeat(59));
    let cases: Vec<(&str, String, Vec<u8>)> = vec![
        (
            "task-bad-timeout",
            "1.0.0".to_owned(),
            task_script_with_header(json!({
                "id": "task-bad-timeout",
                "name": "Bad timeout",
                "version": "1.0.0",
                "defaultTimeout": 301,
                "permissions": {"domains": [], "notify": false, "captcha": false}
            })),
        ),
        (
            "task-long-version",
            long_version.clone(),
            task_script_with_header(json!({
                "id": "task-long-version",
                "name": "Long version",
                "version": long_version,
                "permissions": {"domains": [], "notify": false, "captcha": false}
            })),
        ),
        (
            "task-unknown-permission",
            "1.0.0".to_owned(),
            task_script_with_header(json!({
                "id": "task-unknown-permission",
                "name": "Unknown permission",
                "version": "1.0.0",
                "permissions": {"domains": [], "notify": false, "captcha": false, "extra": true}
            })),
        ),
    ];
    for (id, version, script) in &cases {
        let archive = embedded_task_archive(id, version, script, None);
        let module_sha = hex::encode(Sha256::digest(script));
        let source_id = format!("custom-{id}");
        install_source(
            &store,
            &source_id,
            vec![],
            &catalog(json!([{
                "id": id,
                "category": "scheduled_task",
                "releases": [signed_task_catalog_release(version, &archive, &module_sha)]
            }])),
        );
        let preview = verify_release(&registry, &source_id, id, version, &archive).unwrap();
        assert_eq!(
            preview.verification_state,
            VerificationState::LayoutRejected,
            "{id}"
        );
        assert_eq!(
            preview.layout_findings,
            vec!["runtime_task_policy_rejected"],
            "{id}"
        );
        assert!(!preview.installable());
    }
}

#[test]
fn verify_checks_local_collector_roots_and_capabilities_against_runner_policy() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let too_many_roots = collector_zip("collector", "1.0.0", &["collector.fs.v1"], 33);
    let no_data_capability = collector_zip("collector", "1.0.1", &["clock.v1"], 1);
    let valid = collector_zip("collector", "1.0.2", &["collector.fs.v1"], 1);
    install_source(
        &store,
        "custom",
        vec![],
        &catalog(json!([{
            "id": "collector",
            "category": "local_collector",
            "releases": [
                release("1.0.0", &too_many_roots, None, None),
                release("1.0.1", &no_data_capability, None, None),
                release("1.0.2", &valid, None, None),
            ]
        }])),
    );
    for (version, zip) in [("1.0.0", &too_many_roots), ("1.0.1", &no_data_capability)] {
        let preview = verify_release(&registry, "custom", "collector", version, zip).unwrap();
        assert_eq!(
            preview.verification_state,
            VerificationState::LayoutRejected,
            "{version}"
        );
        assert_eq!(
            preview.layout_findings,
            vec!["runtime_collector_policy_rejected"]
        );
    }
    let preview = verify_release(&registry, "custom", "collector", "1.0.2", &valid).unwrap();
    assert_eq!(preview.verification_state, VerificationState::Unsigned);
    assert_eq!(preview.package_kind, "local_collector");
    assert!(preview.installable());
    let approved = registry
        .approve(
            "collector".to_owned(),
            approve_input("1.0.2", &preview),
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(approved.state, PluginState::Approved);
}

#[test]
fn local_upload_preview_approve_enable_and_compatibility_controls() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let zip = perform_zip("local-fixture", "1.0.0", &["clock.v1"], &[]);

    let entry = registry
        .preview_local_package(&zip, "admin-a".to_owned())
        .unwrap();
    assert!(entry.preview.installable());
    assert_eq!(entry.preview.source_id, LOCAL_UPLOAD_SOURCE_ID);
    assert_eq!(entry.preview.signature_state, SignatureState::Unsigned);
    assert!(entry.preview.permissions.is_some());
    assert_eq!(entry.expected_install_revision, 0);

    // Negative control 1: unsigned acknowledgement is mandatory.
    assert!(registry
        .approve_local_package(
            "local-fixture".to_owned(),
            "1.0.0".to_owned(),
            entry.preview.preview_revision,
            0,
            false,
            false,
            "admin-a".to_owned(),
        )
        .is_err());

    // Negative control 2: stale preview revision is refused.
    assert!(registry
        .approve_local_package(
            "local-fixture".to_owned(),
            "1.0.0".to_owned(),
            entry.preview.preview_revision + 1,
            0,
            true,
            false,
            "admin-a".to_owned(),
        )
        .is_err());

    // Positive control: exact preview + explicit ack approves, then enable works.
    let approved = registry
        .approve_local_package(
            "local-fixture".to_owned(),
            "1.0.0".to_owned(),
            entry.preview.preview_revision,
            entry.expected_install_revision,
            true,
            false,
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(approved.state, PluginState::Approved);
    let enabled = registry
        .enable(
            "local-fixture".to_owned(),
            VersionActionInput {
                version: "1.0.0".to_owned(),
                expected_revision: approved.revision,
            },
            "admin-a".to_owned(),
        )
        .unwrap();
    assert_eq!(enabled.state, PluginState::Enabled);
    assert_eq!(
        enabled.versions.get("1.0.0").map(|v| v.source_id.as_str()),
        Some(super::LOCAL_UPLOAD_SOURCE_ID)
    );

    let healthy = registry.compatibility_items(|_| (true, true)).unwrap();
    assert_eq!(healthy.len(), 1);
    assert!(healthy[0].package_compatible);
    assert!(healthy[0].runtime_ready);

    // Runtime flags independent from package policy compatibility.
    let detached = registry.compatibility_items(|_| (false, false)).unwrap();
    assert_eq!(detached.len(), 1);
    assert!(detached[0].package_compatible);
    assert!(!detached[0].runtime_ready);
}
