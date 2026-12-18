//! Optional hosted CI, one publisher artifact and fixed, read-only operations.
//! Not a general runtime and not an authorization to execute installed plugins.
#![cfg(target_os = "linux")]

#[path = "../tools/a2a-wasm-probe/codearts.rs"]
mod codearts;
use anyhow::{ensure, Context, Result};
use codearts::{
    check_metadata, decode_result, invoke_discovery, isolated, load_module, validate_artifact,
    PROVIDER_INFO,
};

const FIXED_INIT: &[u8] = br#"{"method":"init","params":{}}"#;
const NO_ACCOUNT_CATALOG: &[u8] = br#"{"method":"models.list","params":{"provider":"codearts"}}"#;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoAccountCatalog {
    models: Vec<serde_json::Value>,
    meta: CatalogMeta,
    catalog_only: bool,
    permission_complete: bool,
    source_scope: String,
}

#[derive(serde::Deserialize)]
struct CatalogMeta {
    remote: bool,
    refreshed_at: u64,
}

#[derive(serde::Deserialize)]
struct InitMetadata {
    id: String,
    label: String,
    order: u16,
    default_models: Vec<serde_json::Value>,
    migration_status: MigrationStatus,
}

#[derive(serde::Deserialize)]
struct MigrationStatus {
    provider: String,
    verified: bool,
    verification: String,
}

fn check_fixed_init(bytes: &[u8]) -> Result<()> {
    let [metadata]: [InitMetadata; 1] = decode_result(bytes)?;
    ensure!(
        metadata.id == "codearts"
            && metadata.label == "CodeArts"
            && metadata.order == 28
            && metadata.default_models.is_empty()
            && metadata.migration_status.provider == "codearts"
            && !metadata.migration_status.verified
            && metadata.migration_status.verification == "real_account_not_verified",
        "unexpected pinned CodeArts initialization metadata"
    );
    Ok(())
}

fn check_no_account_catalog(bytes: &[u8]) -> Result<()> {
    let result: NoAccountCatalog = decode_result(bytes)?;
    ensure!(
        result.models.is_empty()
            && !result.meta.remote
            && result.meta.refreshed_at == 0
            && result.catalog_only
            && !result.permission_complete
            && result.source_scope == "host_aggregated_accounts",
        "catalog does not describe the offline no-account branch"
    );
    Ok(())
}

#[test]
fn discovery_rejects_other_bytes_and_ambiguous_metadata() {
    assert!(validate_artifact(b"not the pinned module").is_err());
    let init = serde_json::json!({
        "id":"codearts", "label":"CodeArts", "order":28,"default_models":[],
        "migration_status": {
            "provider":"codearts", "verified":false, "verification":"real_account_not_verified"
        }
    });
    let encoded = |result| serde_json::to_vec(&serde_json::json!({"result":result})).unwrap();
    assert!(check_fixed_init(&encoded(serde_json::json!([init.clone()]))).is_ok());
    assert!(check_fixed_init(&encoded(serde_json::json!([]))).is_err());
    assert!(check_fixed_init(&encoded(serde_json::json!([init.clone(), init.clone()]))).is_err());
    let mut false_claim = init;
    false_claim["migration_status"]["verified"] = serde_json::json!(true);
    assert!(check_fixed_init(&encoded(serde_json::json!([false_claim]))).is_err());
    assert!(check_metadata(br#"{"result":{"id":"other","label":"x","capabilities":{}}}"#).is_err());
    assert!(check_metadata(
        br#"{"result":{"id":"codearts","label":"x","capabilities":{}},"error":"x"}"#
    )
    .is_err());
    assert!(check_metadata(br#"[{"id":"codearts","label":"x","capabilities":{}}]"#).is_err());
    assert!(
        check_metadata(br#"{"result":{"id":"codearts","label":"x","capabilities":{}}}"#).is_ok()
    );
    assert!(check_no_account_catalog(br#"{"result":{"models":[],"meta":{"remote":false,"refreshed_at":0},"catalogOnly":true,"permissionComplete":false,"sourceScope":"host_aggregated_accounts"}}"#).is_ok());
    assert!(check_no_account_catalog(br#"{"result":{"models":[],"meta":{"remote":true,"refreshed_at":0},"catalogOnly":true,"permissionComplete":false,"sourceScope":"host_aggregated_accounts"}}"#).is_err());
}

#[test]
#[ignore = "opt-in only for the pinned discovery OCI workflow"]
fn original_codearts_provider_info_without_host_calls() -> Result<()> {
    isolated()?;
    let (engine, module) = load_module()?;
    invoke_discovery(&engine, &module, PROVIDER_INFO, check_metadata)
        .context("provider.info did not pass")?;
    println!("pinned-codearts-provider-info-verified-with-zero-host-calls");
    // invoke_discovery creates its own Store. No init state is carried into other calls.
    invoke_discovery(&engine, &module, FIXED_INIT, check_fixed_init)
        .context("fixed init did not pass")?;
    println!("pinned-codearts-init-metadata-verified-with-zero-host-calls");
    invoke_discovery(
        &engine,
        &module,
        NO_ACCOUNT_CATALOG,
        check_no_account_catalog,
    )
    .context("accountless models.list did not pass")?;
    println!("pinned-codearts-accountless-catalog-verified-with-zero-host-calls");
    Ok(())
}
