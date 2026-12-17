//! An exact, offline catalog selection is evidence of what a particular
//! document declared, never evidence of publisher identity or authorization.
use serde::de::{Deserialize, Deserializer, Error as _, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt;

use super::{
    id_allowed, interface_version, Category, MAX_CATALOG_BYTES, MAX_ENTRIES, MAX_RELEASES,
};
use crate::plugin_package::PackageKind;

struct UniqueValue(Value);

impl<'de> Deserialize<'de> for UniqueValue {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Unique;
        impl<'de> Visitor<'de> for Unique {
            type Value = UniqueValue;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON with unique object keys")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Self::Value, A::Error> {
                let mut object = Map::new();
                while let Some(key) = input.next_key::<String>()? {
                    if object.contains_key(&key) {
                        return Err(A::Error::custom("duplicate catalog field"));
                    }
                    object.insert(key, input.next_value::<UniqueValue>()?.0);
                }
                Ok(UniqueValue(Value::Object(object)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Self::Value, A::Error> {
                let mut array = Vec::new();
                while let Some(item) = input.next_element::<UniqueValue>()? {
                    array.push(item.0);
                }
                Ok(UniqueValue(Value::Array(array)))
            }
            fn visit_bool<E: serde::de::Error>(self, value: bool) -> Result<Self::Value, E> {
                Ok(UniqueValue(Value::Bool(value)))
            }
            fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<Self::Value, E> {
                Ok(UniqueValue(Value::from(value)))
            }
            fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<Self::Value, E> {
                Ok(UniqueValue(Value::from(value)))
            }
            fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<Self::Value, E> {
                Ok(UniqueValue(Value::from(value)))
            }
            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(UniqueValue(Value::String(value.into())))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(UniqueValue(Value::Null))
            }
        }
        de.deserialize_any(Unique)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Bounds,
    Invalid,
    Disabled,
    Missing,
    Ambiguous,
    Unsupported,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    pub(crate) catalog_sha256: [u8; 32],
    pub(crate) artifact_sha256: [u8; 32],
    pub(crate) size: u64,
    pub(crate) target: &'static str,
}

fn require_enabled(value: &Value) -> Result<(), Error> {
    match value.get("enabled") {
        None | Some(Value::Bool(true)) => Ok(()),
        Some(Value::Bool(false)) => Err(Error::Disabled),
        _ => Err(Error::Invalid),
    }
}

fn unique_match<'a>(rows: &'a [Value], key: &str, exact: &str) -> Result<&'a Value, Error> {
    // Whitespace-altered forms cannot silently shadow an exact spelling.
    let mut candidates = rows.iter().filter(|v| {
        v.get(key)
            .and_then(Value::as_str)
            .is_some_and(|v| v.trim() == exact)
    });
    let found = candidates.next().ok_or(Error::Missing)?;
    if candidates.next().is_some() {
        return Err(Error::Ambiguous);
    }
    if found.get(key).and_then(Value::as_str) != Some(exact) {
        return Err(Error::Invalid);
    }
    Ok(found)
}

pub(crate) fn select(
    bytes: &[u8],
    kind: PackageKind,
    id: &str,
    version: &str,
) -> Result<Selection, Error> {
    if bytes.len() > MAX_CATALOG_BYTES {
        return Err(Error::Bounds);
    }
    let category = match kind {
        PackageKind::ProviderWasm => Category::Agent,
        PackageKind::ScheduledTask => Category::ScheduledTask,
        PackageKind::LocalCollector => Category::LocalCollector,
    };
    if !id_allowed(id, Some(category)) || !crate::plugin_package::valid_version(version) {
        return Err(Error::Invalid);
    }
    let root = serde_json::from_slice::<UniqueValue>(bytes)
        .map_err(|_| Error::Invalid)?
        .0;
    let schema = match (root.get("schemaVersion"), root.get("schema")) {
        (Some(_), Some(_)) => return Err(Error::Ambiguous),
        (Some(v), None) | (None, Some(v)) => v.as_u64().ok_or(Error::Unsupported)?,
        _ => return Err(Error::Unsupported),
    };
    if !matches!(schema, 1 | 2) {
        return Err(Error::Unsupported);
    }
    require_enabled(&root)?;
    let rows = root
        .get("plugins")
        .and_then(Value::as_array)
        .ok_or(Error::Invalid)?;
    if rows.len() > MAX_ENTRIES {
        return Err(Error::Bounds);
    }
    let row = unique_match(rows, "id", id)?;
    require_enabled(row)?;
    let declared = match row.get("category") {
        None if schema == 1 => Category::Agent,
        Some(v) => match v.as_str() {
            Some("agent" | "provider") => Category::Agent,
            Some("scheduled_task") => Category::ScheduledTask,
            Some("local_collector") => Category::LocalCollector,
            _ => return Err(Error::Unsupported),
        },
        _ => return Err(Error::Unsupported),
    };
    if declared != category
        || interface_version(row, "protocol") != Some(1)
        || interface_version(row, "abi") != Some(1)
    {
        return Err(Error::Unsupported);
    }
    // Accept either published layout; a lock never applies fallback precedence.
    let release = if let Some(versions) = row.get("releases") {
        if row.get("version").is_some() || row.get("asset").is_some() {
            return Err(Error::Ambiguous);
        }
        let versions = versions.as_array().ok_or(Error::Invalid)?;
        if versions.len() > MAX_RELEASES {
            return Err(Error::Bounds);
        }
        unique_match(versions, "version", version)?
    } else {
        if row.get("version").and_then(Value::as_str) != Some(version) {
            return Err(Error::Missing);
        }
        row
    };
    require_enabled(release)?;
    let asset = release
        .get("asset")
        .and_then(Value::as_object)
        .ok_or(Error::Invalid)?;
    let (target, max) = category.asset_policy();
    if asset.get("target").and_then(Value::as_str) != Some(target) {
        return Err(Error::Unsupported);
    }
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .filter(|size| *size > 0 && *size <= max)
        .ok_or(Error::Bounds)?;
    let digest = asset
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|value| value.len() == 64)
        .ok_or(Error::Invalid)?;
    let mut artifact_sha256 = [0; 32];
    hex::decode_to_slice(digest, &mut artifact_sha256).map_err(|_| Error::Invalid)?;
    Ok(Selection {
        catalog_sha256: Sha256::digest(bytes).into(),
        artifact_sha256,
        size,
        target,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row() -> Value {
        json!({"id":"fixture", "category":"agent", "version":"1.0.0",
            "asset":{"size":200, "target":"wasm32-unknown-unknown", "sha256":"ab".repeat(32)}})
    }

    fn select_value(value: Value) -> Result<Selection, Error> {
        select(
            &serde_json::to_vec(&value).unwrap(),
            PackageKind::ProviderWasm,
            "fixture",
            "1.0.0",
        )
    }

    #[test]
    fn accepts_legacy_and_version_array() {
        let mut old = row();
        old.as_object_mut().unwrap().remove("category");
        let bytes = serde_json::to_vec(&json!({"schema":1, "plugins":[old]})).unwrap();
        let pinned = select(&bytes, PackageKind::ProviderWasm, "fixture", "1.0.0").unwrap();
        assert_eq!(
            pinned.catalog_sha256,
            <[u8; 32]>::from(Sha256::digest(&bytes))
        );
        assert_eq!(pinned.artifact_sha256, [0xab; 32]);
        let release = json!({"version":"1.0.0", "asset":row()["asset"]});
        assert_eq!(
            select_value(json!({"schemaVersion":2, "plugins":[
            {"id":"fixture", "category":"provider", "releases":[release]}]}))
            .unwrap()
            .size,
            200
        );
        assert_eq!(
            select_value(json!({"schemaVersion":2, "plugins":[row()]}))
                .unwrap()
                .size,
            200
        );
    }

    #[test]
    fn rejects_ambiguous_and_missing_evidence() {
        let mut web = row();
        web["category"] = json!("web");
        assert_eq!(
            select_value(json!({"schema":2,"plugins":[row(),web]})),
            Err(Error::Ambiguous)
        );
        assert_eq!(
            select_value(json!({"schema":2,"plugins":[web]})),
            Err(Error::Unsupported)
        );
        let release = json!({"version":"1.0.0","asset":row()["asset"]});
        let mut duplicate = row();
        duplicate["releases"] = json!([release]);
        assert_eq!(
            select_value(json!({"schema":2,"plugins":[duplicate]})),
            Err(Error::Ambiguous)
        );
        assert_eq!(
            select_value(
                json!({"schema":2,"plugins":[{"id":"fixture","category":"agent",
            "releases":[release,release]}]})
            ),
            Err(Error::Ambiguous)
        );
        assert_eq!(
            select_value(json!({"schema":2,"enabled":false,"plugins":[row()]})),
            Err(Error::Disabled)
        );
        let mut disabled = row();
        disabled["enabled"] = json!(false);
        assert_eq!(
            select_value(json!({"schema":2,"plugins":[disabled]})),
            Err(Error::Disabled)
        );
        assert_eq!(
            select_value(
                json!({"schema":2,"plugins":[{"id":"fixture","category":"agent",
            "version":"2.0.0"}]})
            ),
            Err(Error::Missing)
        );
        for key in ["sha256", "size", "target"] {
            let mut broken = row();
            broken["asset"].as_object_mut().unwrap().remove(key);
            assert!(select_value(json!({"schema":2,"plugins":[broken]})).is_err());
        }
        let raw = br#"{"schema":2,"plugins":[{"id":"fixture","id":"other"}]}"#;
        assert_eq!(
            select(raw, PackageKind::ProviderWasm, "fixture", "1.0.0"),
            Err(Error::Invalid)
        );
        assert_eq!(
            select_value(json!({"schema":2,"plugins":vec![row();MAX_ENTRIES+1]})),
            Err(Error::Bounds)
        );
        assert_eq!(
            select_value(
                json!({"schema":2,"plugins":[{"id":"fixture","category":"agent",
            "releases":vec![release;MAX_RELEASES+1]}]})
            ),
            Err(Error::Bounds)
        );
    }
}
