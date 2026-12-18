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

mod atomcode {
    use super::codearts::{compile_pinned_bytes, invoke_observed};
    use super::{decode_result, ensure, invoke_discovery, isolated, Result};
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::{fs, io::Read};

    const MODULE: &str = "/verified-atomcode.wasm";
    const SIZE: usize = 528_977;
    const SHA: &str = "69079d0b482cf43c3e5ec875edcfbd708d6397cd9e455c1276e3919335a26df1";

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Rejection {
        error: Status,
    }
    #[derive(serde::Deserialize)]
    struct Status {
        status: u16,
    }

    fn rejection(bytes: &[u8]) -> Result<u16> {
        let response: Rejection = serde_json::from_slice(bytes)
            .map_err(|_| anyhow::anyhow!("invalid rejection shape"))?;
        Ok(response.error.status)
    }

    fn request(method: &str, params: Value) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec(
            &json!({"method": method, "params": params}),
        )?)
    }

    fn manual(inputs: Value) -> Result<Vec<u8>> {
        request(
            "account.normalize",
            json!({
                "source": {"kind": "manual", "payload": {"inputs": inputs}}
            }),
        )
    }

    fn load_atomcode_module() -> Result<(wasmtime::Engine, wasmtime::Module)> {
        isolated()?;
        let meta = fs::symlink_metadata(MODULE)?;
        ensure!(
            meta.is_file() && meta.permissions().readonly() && meta.len() == SIZE as u64,
            "expected read-only pinned AtomCode module"
        );
        let mut bytes = Vec::with_capacity(SIZE);
        fs::File::open(MODULE)?
            .take((SIZE + 1) as u64)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() == SIZE && hex::encode(Sha256::digest(&bytes)) == SHA,
            "wrong pinned AtomCode module"
        );
        compile_pinned_bytes(&bytes)
    }

    include!("fixtures/atomcode_login_cancel.rs");

    fn check_provider_info(bytes: &[u8]) -> Result<()> {
        let info: Value = decode_result(bytes)?;
        ensure!(
            info["id"] == "atomcode"
                && info["label"] == "AtomCode"
                && info["order"] == 14
                && info["capabilities"].is_object(),
            "unexpected AtomCode provider.info metadata"
        );
        Ok(())
    }

    #[test]
    #[ignore = "exact official package, isolated offline fixture only"]
    fn offline_manual_account() -> Result<()> {
        let (engine, module) = load_atomcode_module()?;
        invoke_discovery(
            &engine,
            &module,
            &request("provider.info", json!({"provider": "atomcode"}))?,
            check_provider_info,
        )?;

        // The two synthetic credentials never leave this process. Each invocation
        // gets a fresh Store; no host operations, persistence or routing are wired.
        const A: &str = "AIGX_OFFLINE_NOT_A_REAL_TOKEN_ATOMCODE_01";
        const B: &str = "AIGX_OFFLINE_NOT_A_REAL_TOKEN_ATOMCODE_02";
        for (id, token) in [("aigx-fixture-01", A), ("aigx-fixture-02", B)] {
            let input = manual(json!({"accessToken": token, "userId": id}))?;
            let account: Value = invoke_discovery(&engine, &module, &input, decode_result)?;
            let identity = format!("user-{id}");
            ensure!(
                account["identity"] == identity
                    && account["secret"]["accountIdentity"] == identity
                    && account["secret"]["accessToken"] == token
                    && account["desktop"] == false
                    && account["public"]["uid"] == id
                    && account["public"]["hasSession"] == true
                    && account["public"]["hasAccessToken"] == true
                    && account["public"]["hasRefreshToken"] == false
                    && account["public"]["canRefresh"] == false,
                "unexpected offline AtomCode account shape"
            );
            let operation = request("account.identity", json!({"secret": account["secret"]}))?;
            let returned: String = invoke_discovery(&engine, &module, &operation, decode_result)?;
            ensure!(returned == identity, "AtomCode account identity changed");
        }
        for (input, expected) in [
            (json!({"userId": "aigx-fixture-01"}), 502),
            (json!({"credentialJson": "{"}), 400),
        ] {
            let status = invoke_discovery(&engine, &module, &manual(input)?, rejection)?;
            ensure!(status == expected, "unexpected offline AtomCode rejection");
        }
        let (result, count) = invoke_observed(
            &engine,
            &module,
            &manual(json!({"accessToken": A}))?,
            decode_result::<Value>,
        )?;
        ensure!(
            result.is_err() && count == 1,
            "missing identity must stop on disabled host call"
        );
        println!(
            "pinned-atomcode-offline-account-verified accounts=2 rejects=2 disabled_host_refusal=1 provider_info_zero_host_calls=1"
        );
        Ok(())
    }
}
