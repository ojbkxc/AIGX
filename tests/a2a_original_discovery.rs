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
