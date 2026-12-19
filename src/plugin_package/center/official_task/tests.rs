use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::*;
use crate::plugin_package::center::tests::{
    embedded_task_archive, embedded_task_script, public_key_input, sign_embedded_task,
};
use crate::plugin_package::center::{
    ApproveInput, RefreshInput, SourceInput, SourceView, TrustedKeyInput,
};
use crate::storage::FileStore;

const SOURCE: &str = "official";
const ACTOR: &str = "fixture-admin";

fn source(registry: &Registry<'_>, format: Option<SourceSignatureFormat>) -> SourceView {
    registry
        .save_source(
            SOURCE.to_owned(),
            SourceInput {
                url: CATALOG_URL.to_owned(),
                trusted_keys: vec![public_key_input("task-ci-key")],
                signature_format: format,
                expected_revision: 0,
            },
            ACTOR.to_owned(),
        )
        .unwrap()
}

fn release(id: &str, tag: &str, version: &str, archive: &[u8]) -> Value {
    json!({
        "tag_name": tag,
        "draft": false,
        "prerelease": false,
        "assets": [{
            "name": format!("{id}-{version}-task-script.zip"),
            "browser_download_url": exact_delivery_url(id, tag, version),
            "downloadSource": "storage",
            "size": archive.len(),
            "digest": format!("sha256:{}", hex::encode(Sha256::digest(archive))),
        }]
    })
}

fn feed(id: &str, revision: u64, releases: &[Value]) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "schema": 1,
        "revision": revision,
        "plugins": [{
            "id": id,
            "name": "Synthetic future package",
            "enabled": true,
            "requireSigned": true,
            "category": "scheduled_task",
            "protocol": 1,
            "releases": releases,
        }]
    }))
    .unwrap()
}

fn refresh(registry: &Registry<'_>, expected_revision: u64, bytes: Vec<u8>) -> SourceView {
    let target = registry
        .prepare_refresh(SOURCE, RefreshInput { expected_revision })
        .unwrap();
    assert!(target.needs_official_task_transport());
    registry
        .record_official_task_refresh(target, DirectCatalog(bytes), ACTOR.to_owned())
        .unwrap()
}

fn input(source: &SourceView, id: &str, v: &str, tag: &str, sha: &str) -> VerifyOfficialTaskInput {
    let snapshot = source.snapshot.as_ref().unwrap();
    VerifyOfficialTaskInput {
        plugin_id: id.to_owned(),
        version: v.to_owned(),
        release_ref: tag.to_owned(),
        archive_sha256: sha.to_owned(),
        expected_source_revision: source.revision,
        expected_snapshot_revision: snapshot.revision,
        expected_catalog_sha256: snapshot.catalog_sha256.clone(),
    }
}

fn zip(id: &str, v: &str) -> Vec<u8> {
    let script = embedded_task_script(id, v);
    let signature = sign_embedded_task(id, v, &script);
    embedded_task_archive(id, v, &script, Some(signature))
}

#[test]
fn read_only_future_task_never_creates_an_install_preview_and_rejects_old_epoch() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let configured = source(&registry, Some(SourceSignatureFormat::A2aTaskV1));
    let id = format!("new-task-{}", uuid::Uuid::new_v4().simple());
    let first_zip = zip(&id, "2.5.0");
    let first_release = release(&id, "task-2.5.0", "2.5.0", &first_zip);
    let first_pin = hex::encode(Sha256::digest(&first_zip));
    let first_feed = feed(&id, 50, std::slice::from_ref(&first_release));
    let generic = registry
        .prepare_refresh(
            SOURCE,
            RefreshInput {
                expected_revision: configured.revision,
            },
        )
        .unwrap();
    assert!(registry
        .record_refresh(generic, &first_feed, ACTOR.to_owned())
        .is_err());
    let first = refresh(&registry, configured.revision, first_feed);
    assert!(first.snapshot.as_ref().unwrap().entries.is_empty());
    let request = input(&first, &id, "2.5.0", "task-2.5.0", &first_pin);
    let stale = registry
        .prepare_official_task(SOURCE, request.clone())
        .unwrap();
    let before = serde_json::to_vec(&registry.load_book().unwrap().unwrap()).unwrap();
    let result = registry
        .verify_official_task_read_only(
            registry
                .prepare_official_task(SOURCE, request.clone())
                .unwrap(),
            &first_zip,
        )
        .unwrap();
    assert_eq!(result.verification_state, VerificationState::Verified);
    assert_eq!(result.module_binding, Some("matched_publisher_signature"));
    let module_pin = hex::encode(Sha256::digest(embedded_task_script(&id, "2.5.0")));
    assert_eq!(result.module_sha256.as_deref(), Some(module_pin.as_str()));
    let artifacts = super::super::ArtifactStore::new(dir.path());
    assert!(artifacts
        .verify_archive(
            &first_pin,
            first_zip.len() as u64,
            PackageKind::ScheduledTask
        )
        .is_err());
    assert_eq!(
        before,
        serde_json::to_vec(&registry.load_book().unwrap().unwrap()).unwrap()
    );
    assert!(registry.list_installs().unwrap().is_empty());
    let approval = registry
        .approve(
            id.clone(),
            ApproveInput {
                source_id: SOURCE.to_owned(),
                version: "2.5.0".to_owned(),
                expected_install_revision: 0,
                expected_preview_revision: 1,
                acknowledge_unsigned: false,
                confirm_permission_change: false,
            },
            ACTOR.to_owned(),
        )
        .unwrap_err();
    assert!(matches!(
        approval.downcast::<Refusal>(),
        Ok(Refusal::PreviewMissing)
    ));

    let second_zip = zip(&id, "2.6.0");
    let second_pin = hex::encode(Sha256::digest(&second_zip));
    let next_request = input(&first, &id, "2.6.0", "task-2.6.0", &second_pin);
    assert!(registry
        .prepare_official_task(SOURCE, next_request)
        .is_err());
    let second_feed = feed(
        &id,
        51,
        &[
            first_release,
            release(&id, "task-2.6.0", "2.6.0", &second_zip),
        ],
    );
    let same_revision = registry
        .prepare_refresh(
            SOURCE,
            RefreshInput {
                expected_revision: configured.revision,
            },
        )
        .unwrap();
    assert!(registry
        .record_official_task_refresh(
            same_revision,
            DirectCatalog(feed(
                &id,
                50,
                &[release(&id, "task-2.6.0", "2.6.0", &second_zip)]
            )),
            ACTOR.to_owned(),
        )
        .is_err());
    let second = refresh(&registry, configured.revision, second_feed);
    assert!(registry
        .verify_official_task_read_only(stale, &first_zip)
        .is_err());
    assert!(registry.prepare_official_task(SOURCE, request).is_err());
    let build_target = || {
        registry
            .prepare_official_task(
                SOURCE,
                input(&second, &id, "2.6.0", "task-2.6.0", &second_pin),
            )
            .unwrap()
    };
    let wrong = registry
        .verify_official_task_read_only(build_target(), &first_zip)
        .unwrap();
    assert_eq!(wrong.verification_state, VerificationState::DigestMismatch);
    assert_eq!(wrong.module_binding, None);
    let right = registry
        .verify_official_task_read_only(build_target(), &second_zip)
        .unwrap();
    assert_eq!(right.verification_state, VerificationState::Verified);
    let stale_trust = build_target();
    registry
        .save_source(
            SOURCE.to_owned(),
            SourceInput {
                url: CATALOG_URL.to_owned(),
                trusted_keys: vec![public_key_input("new-review-key")],
                signature_format: None,
                expected_revision: configured.revision,
            },
            ACTOR.to_owned(),
        )
        .unwrap();
    assert!(registry
        .verify_official_task_read_only(stale_trust, &second_zip)
        .is_err());
    assert!(registry.load_book().unwrap().unwrap().previews.is_empty());
}

#[test]
fn unknown_signer_and_ambiguous_or_unpinned_delivery_never_produce_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let configured = source(&registry, Some(SourceSignatureFormat::A2aTaskV1));
    let id = "unseen-task";
    let version = "9.1";
    let tag = "release-9.1";
    let module = embedded_task_script(id, version);
    let mut signature = sign_embedded_task(id, version, &module);
    signature["key_id"] = json!("not-approved");
    let archive = embedded_task_archive(id, version, &module, Some(signature));
    let pin = hex::encode(Sha256::digest(&archive));
    let asset = release(id, tag, version, &archive);
    let current = refresh(
        &registry,
        configured.revision,
        feed(id, 1, std::slice::from_ref(&asset)),
    );
    let selected = registry
        .prepare_official_task(SOURCE, input(&current, id, version, tag, &pin))
        .unwrap();
    let invalid = registry
        .verify_official_task_read_only(selected, &archive)
        .unwrap();
    assert_eq!(invalid.signature_detail, "a2a_task_unknown_key");
    assert_eq!(invalid.module_binding, None);
    assert!(invalid.module_sha256.is_none());

    let mut wrong_url = asset.clone();
    wrong_url["assets"][0]["browser_download_url"] = json!("https://agent2api.dev/other");
    let mut duplicate = asset.clone();
    duplicate["assets"]
        .as_array_mut()
        .unwrap()
        .push(asset["assets"][0].clone());
    let mut prerelease = asset.clone();
    prerelease["prerelease"] = json!(true);
    let mut missing_pin = asset.clone();
    missing_pin["assets"][0]
        .as_object_mut()
        .unwrap()
        .remove("digest");
    for (i, bad) in [wrong_url, duplicate, prerelease, missing_pin]
        .into_iter()
        .enumerate()
    {
        let bad_feed = feed(id, (i + 2) as u64, &[bad]);
        let current = refresh(&registry, configured.revision, bad_feed);
        assert!(registry
            .prepare_official_task(SOURCE, input(&current, id, version, tag, &pin))
            .is_err());
    }
    let ambiguous = refresh(
        &registry,
        configured.revision,
        feed(id, 6, &[asset.clone(), asset]),
    );
    assert!(registry
        .prepare_official_task(SOURCE, input(&ambiguous, id, version, tag, &pin))
        .is_err());
    let incomplete = registry
        .prepare_refresh(
            SOURCE,
            RefreshInput {
                expected_revision: configured.revision,
            },
        )
        .unwrap();
    assert!(registry
        .record_official_task_refresh(incomplete, DirectCatalog(b"{}".to_vec()), ACTOR.to_owned())
        .is_err());
    let persisted = registry.list_sources().unwrap().pop().unwrap();
    assert_eq!(
        persisted.snapshot.unwrap().revision,
        ambiguous.snapshot.unwrap().revision
    );
}

#[test]
fn detached_source_cannot_use_official_bridge_and_request_has_no_url_input() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let configured = source(&registry, None);
    let archive = zip("fixture", "1.0");
    let release = release("fixture", "v1.0", "1.0", &archive);
    let target = registry
        .prepare_refresh(
            SOURCE,
            RefreshInput {
                expected_revision: configured.revision,
            },
        )
        .unwrap();
    assert!(!target.needs_official_task_transport());
    let current = registry
        .record_refresh(target, &feed("fixture", 1, &[release]), ACTOR.to_owned())
        .unwrap();
    let archive_pin = hex::encode(Sha256::digest(&archive));
    assert!(registry
        .prepare_official_task(
            SOURCE,
            input(&current, "fixture", "1.0", "v1.0", &archive_pin)
        )
        .is_err());
    assert!(serde_json::from_value::<VerifyOfficialTaskInput>(json!({
        "plugin_id": "fixture", "version": "1.0", "release_ref": "v1.0",
        "archive_sha256": "a".repeat(64), "expected_source_revision": 1,
        "expected_snapshot_revision": 1, "expected_catalog_sha256": "b".repeat(64),
        "url": "https://agent2api.dev/"
    }))
    .is_err());
}

#[test]
fn transport_requires_vetted_route_direct_full_response_and_exact_size() {
    let published: SocketAddr = "1.1.1.1:443".parse().unwrap();
    let unrelated = "127.0.0.1:443".parse().unwrap();
    assert_eq!(
        vetted_addresses([published, published]).unwrap(),
        [published]
    );
    assert_eq!(
        vetted_addresses([published, unrelated]),
        Err(FetchError::Address)
    );
    let headers = header::HeaderMap::new();
    for status in [StatusCode::FOUND, StatusCode::PARTIAL_CONTENT] {
        assert_eq!(
            validate_response(status, &headers, Some(3), 3, Some(3)),
            Err(FetchError::RejectedResponse)
        );
    }
    assert_eq!(
        validate_response(StatusCode::OK, &headers, Some(4), 3, Some(3)),
        Err(FetchError::Size)
    );
    assert!(validate_response(StatusCode::OK, &headers, None, 3, Some(3)).is_ok());
}

#[tokio::test]
#[ignore = "dedicated original-byte interoperability job, no guest execution"]
async fn fixed_public_status_watch_reaches_read_only_bridge_through_pinned_tls() {
    crate::install_rustls_provider_for_tests();
    const ID: &str = "agent2api-task-ai-status-watch";
    const VERSION: &str = "1.0.0";
    const TAG: &str = "task-ai-status-watch-v1.0.0";
    const PIN: &str = "06eb45d958cf3e5f67d464aa27e1fa91ea353d48582d191870d1a286d0149256";
    const MODULE: &str = "a40a225d578f8d2f79c7e747ae374c0b059ad3eaee491447b2a5c3ae9690c5c8";
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let source = registry
        .save_source(
            SOURCE.to_owned(),
            SourceInput {
                url: CATALOG_URL.to_owned(),
                trusted_keys: vec![TrustedKeyInput {
                    key_id: "official-2026".to_owned(),
                    public_key: "7cdac378ff9bf23b72ae1b686f19859b3c802c26eed13c699f7df39f027352d6"
                        .to_owned(),
                }],
                signature_format: Some(SourceSignatureFormat::A2aTaskV1),
                expected_revision: 0,
            },
            ACTOR.to_owned(),
        )
        .unwrap();
    let refresh = registry
        .prepare_refresh(
            SOURCE,
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let published = registry
        .record_official_task_refresh(refresh, download_catalog().await.unwrap(), ACTOR.to_owned())
        .unwrap();
    let target = registry
        .prepare_official_task(SOURCE, input(&published, ID, VERSION, TAG, PIN))
        .unwrap();
    let original = target.download().await.unwrap();
    let report = registry
        .verify_official_task_read_only(target, &original)
        .unwrap();
    assert_eq!(report.verification_state, VerificationState::Verified);
    assert_eq!(report.module_binding, Some("matched_publisher_signature"));
    assert_eq!(report.module_sha256.as_deref(), Some(MODULE));
    assert!(registry.load_book().unwrap().unwrap().previews.is_empty());
    assert!(registry.list_installs().unwrap().is_empty());
    eprintln!("official-a2a-task-bridge-verified preview_saved=false runtime_authorized=false");
}
