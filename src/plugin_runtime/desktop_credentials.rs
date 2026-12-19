//! Fixed-path desktop credential readers for the provider packages that declare
//! `desktop.credentials.v1` + a provider-matching native helper.
//!
//! Only official client locations are read; plugins never pass paths. Every
//! failure is the fixed `desktop_credentials_unavailable` code so no path,
//! file content or credential material leaks into error messages.

#![allow(clippy::collapsible_if)]
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::host::HostFailure;

pub const MAX_FILE_BYTES: u64 = 256 * 1024;

pub fn unavailable() -> HostFailure {
    HostFailure::new(
        "desktop_credentials_unavailable",
        "desktop client login state is unavailable, not signed in, or unsupported",
    )
}

/// Provider-matching helper id for the supported packages.
pub fn helper_id(provider: &str) -> Option<&'static str> {
    match provider {
        "workbuddy" => Some("desktop.credentials.workbuddy.v1"),
        "workbuddy-intl" => Some("desktop.credentials.workbuddy-intl.v1"),
        "raccoon" => Some("desktop.credentials.raccoon.v1"),
        "loomy" => Some("desktop.credentials.loomy.v1"),
        _ => None,
    }
}

fn absolute_env(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

fn home() -> Result<PathBuf, HostFailure> {
    #[cfg(windows)]
    let name = "USERPROFILE";
    #[cfg(not(windows))]
    let name = "HOME";
    absolute_env(name).ok_or_else(unavailable)
}

fn app_data() -> Result<PathBuf, HostFailure> {
    #[cfg(windows)]
    {
        absolute_env("APPDATA")
            .or_else(|| home().ok().map(|path| path.join("AppData/Roaming")))
            .ok_or_else(unavailable)
    }
    #[cfg(target_os = "macos")]
    {
        Ok(home()?.join("Library/Application Support"))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        absolute_env("XDG_CONFIG_HOME")
            .or_else(|| home().ok().map(|path| path.join(".config")))
            .ok_or_else(unavailable)
    }
}

fn regular(path: &Path) -> Result<std::fs::Metadata, HostFailure> {
    let mut current = Some(path);
    while let Some(entry) = current {
        let meta = std::fs::symlink_metadata(entry).map_err(|_| unavailable())?;
        if meta.file_type().is_symlink() {
            return Err(unavailable());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(unavailable());
            }
        }
        current = entry
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty());
    }
    let meta = std::fs::metadata(path).map_err(|_| unavailable())?;
    if !meta.is_file() {
        return Err(unavailable());
    }
    Ok(meta)
}

fn read_bytes(path: &Path, maximum: u64) -> Result<Vec<u8>, HostFailure> {
    let meta = regular(path)?;
    if meta.len() == 0 || meta.len() > maximum {
        return Err(unavailable());
    }
    std::fs::read(path).map_err(|_| unavailable())
}

fn read_object(path: &Path, maximum: u64) -> Result<Value, HostFailure> {
    let bytes = read_bytes(path, maximum)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
    if !value.is_object() {
        return Err(unavailable());
    }
    Ok(value)
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn content(path: &Path, value: Value) -> Result<Value, HostFailure> {
    let content = serde_json::to_string(&value).map_err(|_| unavailable())?;
    if content.len() > MAX_FILE_BYTES as usize {
        return Err(unavailable());
    }
    Ok(json!({
        "sourceId": digest(path.to_string_lossy().as_bytes()),
        "sourceRevision": digest(content.as_bytes()),
        "content": content,
    }))
}

fn project(value: &Value, keys: &[&str]) -> Value {
    let mut result = serde_json::Map::new();
    for key in keys {
        if let Some(item) = value.get(*key) {
            result.insert((*key).to_string(), item.clone());
        }
    }
    Value::Object(result)
}

fn non_empty_field(value: &Value, keys: &[&str]) -> bool {
    keys.iter().any(|key| {
        value.get(*key).is_some_and(|field| {
            !field.is_null() && field.as_str().is_none_or(|text| !text.trim().is_empty())
        })
    })
}

fn workbuddy(provider: &str) -> Result<Value, HostFailure> {
    #[cfg(windows)]
    let base = absolute_env("LOCALAPPDATA").ok_or_else(unavailable)?;
    #[cfg(target_os = "macos")]
    let base = home()?.join("Library/Application Support");
    #[cfg(not(any(windows, target_os = "macos")))]
    let base = home()?.join(".local/share");
    let root = base.join("CodeBuddyExtension/Data/Public/auth");
    let prefix = if provider == "workbuddy-intl" {
        "workbuddy-desktop-ai"
    } else {
        "workbuddy-desktop"
    };
    let current = root.join(format!("{prefix}.info"));
    let path = if current.exists() {
        current
    } else {
        let entries = std::fs::read_dir(&root).map_err(|_| unavailable())?;
        let mut files = Vec::new();
        for entry in entries.take(2049) {
            let entry = entry.map_err(|_| unavailable())?;
            let candidate = entry.path();
            let Some(name) = candidate.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if name.starts_with(&format!("{prefix}.")) && name.ends_with(".info") {
                files.push(candidate);
            }
        }
        if files.len() > 2048 {
            return Err(unavailable());
        }
        files.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
        files.into_iter().next().ok_or_else(unavailable)?
    };
    let value = read_object(&path, MAX_FILE_BYTES)?;
    let account_keys = [
        "uid",
        "nickname",
        "type",
        "enterpriseId",
        "enterpriseName",
        "departmentFullName",
        "oneidAccountId",
        "idp",
    ];
    let auth_keys = [
        "accessToken",
        "access_token",
        "token",
        "refreshToken",
        "refresh_token",
        "expiresAt",
        "expires_at",
        "refreshExpiresAt",
        "refresh_expires_at",
        "domain",
        "tokenType",
    ];
    let mut result = project(&value, &["edition", "endpoint", "prefixPath", "platform"]);
    let account = project(value.get("account").unwrap_or(&Value::Null), &account_keys);
    let mut auth = project(value.get("auth").unwrap_or(&Value::Null), &auth_keys);
    if let Some(object) = auth.as_object_mut() {
        for key in auth_keys {
            if object.get(key).is_some_and(|field| {
                !field.is_null() && field.as_str().is_none_or(|text| !text.trim().is_empty())
            }) {
                continue;
            }
            if let Some(field) = value.get(key) {
                object.insert(key.to_string(), field.clone());
            }
        }
    }
    if let Some(object) = result.as_object_mut() {
        object.insert("account".to_string(), account);
        object.insert("auth".to_string(), auth);
    }
    if !non_empty_field(
        result.get("auth").unwrap_or(&Value::Null),
        &[
            "accessToken",
            "access_token",
            "token",
            "refreshToken",
            "refresh_token",
        ],
    ) {
        return Err(unavailable());
    }
    content(&path, result)
}

fn raccoon_selected() -> Result<PathBuf, HostFailure> {
    if let Some(root) = absolute_env("RACCOON_BOX_AGENT_CONFIG_DIR")
        .or_else(|| absolute_env("BOX_AGENT_CONFIG_DIR"))
    {
        return Ok(root.join("auth.json"));
    }
    if let Some(root) = absolute_env("BOX_AGENT_HOME") {
        return Ok(root.join("config/auth.json"));
    }
    let home = home()?;
    let roots = vec![app_data()?.join("office-raccoon")];
    #[cfg(windows)]
    let roots = {
        let mut roots = roots;
        roots.push(home.join(".office-raccoon"));
        roots
    };
    let marker = ".raccoon-lab-client.json";
    if roots
        .first()
        .is_some_and(|root| root.is_dir() && !root.join(marker).exists())
    {
        return Ok(home.join(".box-agent/config/auth.json"));
    }
    for root in roots {
        if let Ok(value) = read_object(&root.join(marker), 4096) {
            if value["application"] == "@raccoon/office-desktop" && value["version"] == 1 {
                return Ok(root.join("agent/config/auth.json"));
            }
        }
    }
    Ok(home.join(".box-agent/config/auth.json"))
}

fn raccoon() -> Result<Value, HostFailure> {
    let path = raccoon_selected()?;
    let value = read_object(&path, MAX_FILE_BYTES)?;
    let groups: &[&[&str]] = &[
        &["accessToken", "access_token", "token", "auth_token"],
        &["refreshToken", "refresh_token"],
        &["expiresAt", "tokenExpiresAt"],
        &["userId"],
        &["officeIdentity", "office_identity"],
        &["officeOrgName", "office_org_name"],
        &["officeOrgRole", "office_org_role"],
    ];
    let present = |value: &Value| {
        !value.is_null() && value.as_str().is_none_or(|text| !text.trim().is_empty())
    };
    let mut result = serde_json::Map::new();
    for aliases in groups {
        let selected = aliases
            .iter()
            .find_map(|key| value.get(*key).filter(|item| present(item)))
            .or_else(|| {
                aliases.iter().find_map(|key| {
                    value
                        .get("auth")
                        .and_then(|auth| auth.get(*key))
                        .filter(|item| present(item))
                })
            });
        if let Some(item) = selected {
            result.insert(aliases[0].to_string(), item.clone());
        }
    }
    if result
        .get("accessToken")
        .and_then(Value::as_str)
        .is_none_or(|value| value.trim().is_empty())
    {
        return Err(unavailable());
    }
    content(&path, Value::Object(result))
}

fn loomy_root() -> Result<PathBuf, HostFailure> {
    #[cfg(windows)]
    {
        let base = absolute_env("APPDATA").unwrap_or_else(|| {
            home()
                .unwrap_or_else(|_| PathBuf::from(""))
                .join("AppData/Roaming")
        });
        Ok(base.join("Loomy"))
    }
    #[cfg(target_os = "macos")]
    {
        let base = home()?.join("Library/Application Support");
        if base.join("loomy").is_dir() {
            Ok(base.join("loomy"))
        } else {
            Ok(base.join("Loomy"))
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Ok(absolute_env("XDG_CONFIG_HOME")
            .or_else(|| home().ok().map(|path| path.join(".config")))
            .unwrap_or_else(|| PathBuf::from(".config"))
            .join("Loomy"))
    }
}

fn loomy() -> Result<Value, HostFailure> {
    let root = loomy_root()?;
    let candidates = vec![
        root.join("auth-session.json"),
        root.join("userData/auth-session.json"),
    ];
    #[cfg(windows)]
    let candidates = {
        let mut candidates = candidates;
        if let Some(username) = std::env::var("USERNAME")
            .ok()
            .filter(|name| {
                !name.is_empty()
                    && name.len() <= 256
                    && !name.contains(['/', '\\'])
                    && !name.chars().any(char::is_control)
            })
            .or_else(|| {
                home()
                    .ok()?
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(str::to_string)
            })
        {
            let digest = format!("{:x}", Sha256::digest(username.as_bytes()));
            let public = absolute_env("PUBLIC").unwrap_or_else(|| PathBuf::from("C:/Users/Public"));
            candidates.push(
                public
                    .join("Loomy")
                    .join(&digest[..12])
                    .join("userData/auth-session.json"),
            );
        }
        candidates
    };
    for path in candidates {
        if !path.exists() {
            continue;
        }
        let value = read_object(&path, MAX_FILE_BYTES)?;
        let scalar = |keys: &[&str]| {
            keys.iter()
                .find_map(|key| match &value[*key] {
                    Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
                    Value::Number(number) if number.is_i64() || number.is_u64() => {
                        Some(number.to_string())
                    }
                    _ => None,
                })
                .unwrap_or_default()
        };
        let session = scalar(&["session"]);
        let uid = scalar(&["userid", "userId", "user_id"]);
        let phone = scalar(&["phone"]);
        if session.is_empty()
            || session.len() > 8192
            || !session.is_ascii()
            || session
                .bytes()
                .any(|byte| byte.is_ascii_control() || byte.is_ascii_whitespace())
            || (uid.is_empty() && phone.is_empty())
            || uid.len() > 256
            || phone.len() > 256
            || uid.chars().any(char::is_control)
            || phone.chars().any(char::is_control)
            || uid.contains(&session)
            || phone.contains(&session)
        {
            return Err(unavailable());
        }
        return content(
            &path,
            json!({"session": session, "userId": uid, "phone": phone}),
        );
    }
    Err(unavailable())
}

/// Read the fixed official client login state for `provider`.
pub fn read(provider: &str) -> Result<Value, HostFailure> {
    match provider {
        "workbuddy" | "workbuddy-intl" => workbuddy(provider),
        "raccoon" => raccoon(),
        "loomy" => loomy(),
        _ => Err(unavailable()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_ids_match_supported_providers() {
        assert_eq!(helper_id("loomy"), Some("desktop.credentials.loomy.v1"));
        assert_eq!(
            helper_id("workbuddy-intl"),
            Some("desktop.credentials.workbuddy-intl.v1")
        );
        assert_eq!(helper_id("codearts"), None);
        assert_eq!(
            read("codearts").unwrap_err().code,
            "desktop_credentials_unavailable"
        );
    }
}
