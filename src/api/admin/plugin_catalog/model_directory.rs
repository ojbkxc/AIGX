//! Join the provider registry to the model review snapshot, never to dispatch.
//! A newly created account need not have a model catalog. Keep that account
//! discoverable without inventing a model, publishing one, or creating a draft.
use crate::plugin_package::provider_accounts::AccountView;
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn attach(data: &mut Value, registry: &[AccountView]) -> anyhow::Result<()> {
    let catalogs = data["accounts"]
        .as_array_mut()
        .ok_or_else(|| anyhow::anyhow!("invalid account catalog projection"))?;
    // Both source books validate unique identifiers and pre-enrollment bindings
    // on read. Use exact server IDs (not provider/display names) and full locks.
    let by_id: HashMap<String, usize> = catalogs
        .iter()
        .enumerate()
        .filter_map(|(i, row)| Some((row["account_id"].as_str()?.to_owned(), i)))
        .collect();
    anyhow::ensure!(by_id.len() == catalogs.len(), "ambiguous catalog snapshot");
    let mut directory = Vec::with_capacity(registry.len());
    for account in registry {
        let target = account.pre_enroll_account_id();
        let lock = serde_json::to_value(account.source_lock())?;
        let linked = target
            .and_then(|id| by_id.get(id).copied())
            .filter(|&i| catalogs[i]["source_lock"] == lock);
        let binding = match (target, linked) {
            (_, Some(_)) => "linked",
            (None, _) => "unlinked",
            _ => "mismatch",
        };
        let catalog_id = if let Some(i) = linked {
            let row = &mut catalogs[i];
            row["provider_account_id"] = json!(account.id());
            row["provider_account_status"] = json!(account.status());
            row["tenant_id"] = json!(account.tenant_id());
            row["dispatch_eligible"] = json!(account.dispatch_eligible());
            if let Some(label) = account.label() {
                row["account_label"] = json!(label);
            }
            target
        } else {
            None
        };
        directory.push(json!({
            "provider_account_id":account.id(), "tenant_id":account.tenant_id(),
            "provider":account.provider(), "plugin_id":account.source_lock().id(),
            "generation":account.generation(), "revision":account.usage_revision(),
            "label":account.label(), "status":account.status(), "binding_state":binding,
            "catalog_account_id":catalog_id
        }));
    }
    data["registry_accounts"] = Value::Array(directory);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        plugin_package::{
            account_registry::Registry,
            provider_accounts::{ActionInput, CreateInput, InitialDisplay, ProviderAccounts},
        },
        storage::FileStore,
    };

    #[test]
    fn registration_is_visible_without_creating_models_or_guessing_other_tenants() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_owned()).unwrap();
        let catalogs = Registry::new(&store).unwrap();
        let create = |tenant: &str| {
            accounts.create_gated(CreateInput {
                tenant_id: Some(tenant.into()), channel_id: String::new(), provider:"demo".into(),
                source_lock: serde_json::from_value(json!({
                    "id":"demo-plugin","version":"1.0.0","target":"wasm32-unknown-unknown",
                    "catalog_sha256":"b".repeat(64),"archive_sha256":"a".repeat(64),"archive_bytes":10
                })).unwrap(), pre_enroll_account_id: None,
            }, None, "admin".into(), 100, true, InitialDisplay {
                label: Some("same name".into()), ..Default::default()
            }).unwrap()
        };
        let first = create("first");
        let other = create("second");
        let snapshot = || serde_json::to_value(catalogs.unified_catalog_view().unwrap()).unwrap();
        let mut data = snapshot();
        attach(&mut data, &accounts.list(101).unwrap()).unwrap();
        assert_eq!(data["accounts"], json!([]));
        assert_eq!(data["aliases"], json!([]));
        assert_eq!(data["registry_accounts"].as_array().unwrap().len(), 2);
        let find = |data: &Value, id: &str| {
            data["registry_accounts"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["provider_account_id"] == id)
                .unwrap()
                .clone()
        };
        assert_eq!(
            find(&data, first.id()),
            json!({
                "provider_account_id": first.id(),"tenant_id":"first","provider":"demo","plugin_id":"demo-plugin",
                "generation":first.generation(),"revision":first.usage_revision(),"label":"same name",
                "status":"pending_login","binding_state":"unlinked","catalog_account_id":null
            })
        );
        assert!(catalogs.list().unwrap().is_empty());
        let linked = accounts
            .link_private_catalog(
                first.id(),
                "demo",
                ActionInput {
                    expected_revision: first.usage_revision(),
                    actor: "admin".into(),
                },
                102,
            )
            .unwrap();
        let id = linked.pre_enroll_account_id().unwrap();
        let mut exact = snapshot();
        let providers = accounts.list(103).unwrap();
        attach(&mut exact, &providers).unwrap();
        assert_eq!(find(&exact, first.id())["catalog_account_id"], id);
        assert_eq!(find(&exact, first.id())["binding_state"], "linked");
        assert!(find(&exact, other.id())["catalog_account_id"].is_null());
        assert_eq!(exact["accounts"][0]["provider_account_id"], first.id());
        assert_eq!(exact["accounts"][0]["account_id"], id);
        assert_eq!(exact["accounts"][0]["models"], json!([]));
        assert_eq!(exact["accounts"][0]["published"], false);
        assert_eq!(exact["aliases"], json!([]));
        let mut mismatch = snapshot();
        mismatch["accounts"][0]["source_lock"]["catalog_sha256"] = json!("c".repeat(64));
        attach(&mut mismatch, &providers).unwrap();
        assert_eq!(find(&mismatch, first.id())["binding_state"], "mismatch");
        assert!(find(&mismatch, first.id())["catalog_account_id"].is_null());
        assert!(mismatch["accounts"][0].get("provider_account_id").is_none());

        let mut ambiguous = snapshot();
        let duplicate = ambiguous["accounts"][0].clone();
        ambiguous["accounts"]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        assert!(attach(&mut ambiguous, &providers).is_err());
    }
}
