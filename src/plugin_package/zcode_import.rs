//! `zcode-switch` `.zsb` 加密包解密、明文导出包解析与本机账号目录扫描。
//!
//! 协议对齐 Agent2API `core/import_zcode_switch.rs`：
//! - 加密包（`format == "zsw-accounts-bundle"` 或含 `kdf` + `cipher.algo == "aes-256-gcm"`）：
//!   PBKDF2-HMAC-SHA256 + AES-256-GCM（12B nonce、16B tag、密文 ≤ 16 MiB）。
//! - 明文包（`format == "zcode-switch-accounts"` 或 `{ accounts: [...] }`）。
//! - `enc:v1:<nonce>.<tag>.<ciphertext>` 字段解密：使用 `ZCODE_CREDENTIAL_SECRET`
//!   或 `zcode-credential-fallback:{platform}:{home}:{username}` 的 SHA-256 派生密钥。
//!
//! 扫描接口永不返回明文 secret/token，仅返回脱敏摘要与可导入状态。

use std::num::NonZeroU32;
use std::path::{Path, PathBuf};

use aes_gcm::aead::Aead as _;
use aes_gcm::{Aes256Gcm, KeyInit as _, Nonce};
use base64::{engine::general_purpose::STANDARD as B64_STD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const SEALED_BUNDLE_FORMAT: &str = "zsw-accounts-bundle";
const PLAIN_BUNDLE_FORMAT: &str = "zcode-switch-accounts";
const ENC_V1_PREFIX: &str = "enc:v1:";
const MIN_KDF_ITERS: u64 = 1_000;
const MAX_KDF_ITERS: u64 = 1_000_000;
const MAX_BUNDLE_DATA_BYTES: usize = 16 * 1024 * 1024;
const MAX_SCAN_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZcodeScanAccount {
    pub(crate) id: String,
    pub(crate) provider: String,
    pub(crate) name: String,
    pub(crate) email: String,
    pub(crate) source_file: String,
    pub(crate) encrypted: bool,
    pub(crate) decryptable: bool,
    pub(crate) importable: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) reason: String,
    #[allow(dead_code)]
    #[serde(skip_serializing, skip_deserializing)]
    pub(crate) raw_record: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZcodeScanReport {
    pub(crate) found: bool,
    pub(crate) provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) directory: String,
    pub(crate) total: usize,
    pub(crate) importable_count: usize,
    pub(crate) accounts: Vec<ZcodeScanAccount>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) reason: String,
}

pub(crate) fn is_sealed_bundle(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    if map.get("format").and_then(Value::as_str) == Some(SEALED_BUNDLE_FORMAT) {
        return true;
    }
    map.get("kdf").is_some_and(Value::is_object)
        && map
            .get("cipher")
            .and_then(Value::as_object)
            .and_then(|c| c.get("algo"))
            .and_then(Value::as_str)
            == Some("aes-256-gcm")
}

pub(crate) fn is_plain_bundle(value: &Value) -> bool {
    value.get("format").and_then(Value::as_str) == Some(PLAIN_BUNDLE_FORMAT)
        && value.get("accounts").is_some_and(Value::is_array)
}

/// 解密 `zcode-switch` 导出的 `.zsb`（`zsw-accounts-bundle`）口令加密包。
#[allow(dead_code)]
pub(crate) fn open_sealed_bundle(envelope: &Value, password: &str) -> Result<Value, String> {
    let password = password.trim();
    if password.is_empty() {
        return Err("该文件为 zcode-switch 加密导出包（.zsb），请输入导出时设置的口令".to_owned());
    }
    let kdf = envelope
        .get("kdf")
        .and_then(Value::as_object)
        .ok_or_else(|| ".zsb 文件缺少密钥派生参数（kdf）".to_owned())?;
    let algo = kdf.get("algo").and_then(Value::as_str).unwrap_or("");
    if !algo.is_empty() && algo != "pbkdf2-hmac-sha256" && algo != "pbkdf2-sha256" {
        return Err(format!("不支持的 .zsb 密钥派生算法：{algo}"));
    }
    let iters = kdf
        .get("iters")
        .or_else(|| kdf.get("iterations"))
        .and_then(Value::as_u64)
        .unwrap_or(100_000);
    if !(MIN_KDF_ITERS..=MAX_KDF_ITERS).contains(&iters) {
        return Err(".zsb 文件密钥派生迭代次数超出安全范围".to_owned());
    }
    let salt_raw = kdf.get("salt").and_then(Value::as_str).unwrap_or("");
    let salt = B64_STD
        .decode(salt_raw.trim())
        .map_err(|_| ".zsb 文件 salt 格式无效".to_owned())?;
    if !(8..=64).contains(&salt.len()) {
        return Err(".zsb 文件 salt 长度无效".to_owned());
    }

    let cipher_obj = envelope
        .get("cipher")
        .and_then(Value::as_object)
        .ok_or_else(|| ".zsb 文件缺少加密段（cipher）".to_owned())?;
    let cipher_algo = cipher_obj
        .get("algo")
        .or_else(|| cipher_obj.get("algorithm"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !cipher_algo.is_empty() && cipher_algo != "aes-256-gcm" {
        return Err(format!("不支持的 .zsb 加密算法：{cipher_algo}"));
    }
    let nonce_bytes = B64_STD
        .decode(
            cipher_obj
                .get("nonce")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim(),
        )
        .map_err(|_| ".zsb 文件 nonce 格式无效".to_owned())?;
    let tag_bytes = B64_STD
        .decode(
            cipher_obj
                .get("tag")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim(),
        )
        .map_err(|_| ".zsb 文件 tag 格式无效".to_owned())?;
    let data_raw = cipher_obj
        .get("data")
        .or_else(|| cipher_obj.get("ciphertext"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let data_bytes = B64_STD
        .decode(data_raw.trim())
        .map_err(|_| ".zsb 文件密文数据格式无效".to_owned())?;
    if nonce_bytes.len() != 12 || tag_bytes.len() != 16 || data_bytes.len() > MAX_BUNDLE_DATA_BYTES
    {
        return Err(".zsb 文件密文参数或体积异常".to_owned());
    }

    let mut key = [0u8; 32];
    let iterations = NonZeroU32::new(iters as u32).ok_or_else(|| ".zsb 迭代次数无效".to_owned())?;
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        iterations,
        &salt,
        password.as_bytes(),
        &mut key,
    );
    let cipher =
        Aes256Gcm::new_from_slice(&key).map_err(|_| "初始化 .zsb 解密器失败".to_owned())?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let mut combined = Vec::with_capacity(data_bytes.len() + tag_bytes.len());
    combined.extend_from_slice(&data_bytes);
    combined.extend_from_slice(&tag_bytes);
    let plain = cipher
        .decrypt(nonce, combined.as_slice())
        .map_err(|_| "口令错误或 .zsb 导出包已损坏，解密失败".to_owned())?;
    serde_json::from_slice(&plain).map_err(|_| ".zsb 解密后不是有效的 JSON 账号包".to_owned())
}

fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

fn candidate_homes() -> Vec<PathBuf> {
    let mut homes = Vec::new();
    for key in ["ZCODE_SWITCH_HOME", "USERPROFILE", "HOME"] {
        if let Ok(raw) = std::env::var(key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let path = PathBuf::from(trimmed);
                if path.is_absolute() && !homes.iter().any(|existing| existing == &path) {
                    homes.push(path);
                }
            }
        }
    }
    homes
}

fn candidate_usernames() -> Vec<String> {
    let mut users = Vec::new();
    for key in ["USERNAME", "USER", "LOGNAME"] {
        if let Ok(raw) = std::env::var(key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && !users.iter().any(|u| u == trimmed) {
                users.push(trimmed.to_owned());
            }
        }
    }
    if users.is_empty() {
        users.push("unknown".to_owned());
    }
    users
}

fn candidate_enc_v1_secrets() -> Vec<String> {
    let mut secrets = Vec::new();
    if let Ok(custom) = std::env::var("ZCODE_CREDENTIAL_SECRET") {
        if !custom.is_empty() {
            secrets.push(custom);
        }
    }
    let platform = node_platform();
    for home in candidate_homes() {
        let home_str = home.display().to_string();
        for user in candidate_usernames() {
            let candidate = format!("zcode-credential-fallback:{platform}:{home_str}:{user}");
            if !secrets.contains(&candidate) {
                secrets.push(candidate);
            }
        }
    }
    secrets
}

fn decrypt_enc_v1_with_secret(raw: &str, secret: &str) -> Option<String> {
    let body = raw.trim().strip_prefix(ENC_V1_PREFIX)?;
    let mut parts = body.splitn(3, '.');
    let nonce_b64 = parts.next()?;
    let tag_b64 = parts.next()?;
    let ct_b64 = parts.next()?;
    let nonce_bytes = B64_STD.decode(nonce_b64).ok()?;
    let tag_bytes = B64_STD.decode(tag_b64).ok()?;
    let ct_bytes = B64_STD.decode(ct_b64).ok()?;
    if nonce_bytes.len() != 12 || tag_bytes.len() != 16 {
        return None;
    }
    let key = Sha256::digest(secret.as_bytes());
    let cipher = Aes256Gcm::new_from_slice(&key).ok()?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let mut combined = Vec::with_capacity(ct_bytes.len() + tag_bytes.len());
    combined.extend_from_slice(&ct_bytes);
    combined.extend_from_slice(&tag_bytes);
    let plain = cipher.decrypt(nonce, combined.as_slice()).ok()?;
    String::from_utf8(plain).ok()
}

/// 递归解密对象中的 `enc:v1:...` 字符串字段；返回 `(解密是否全部成功, 是否遇到加密字段)`。
pub(crate) fn decrypt_enc_v1_fields(value: &mut Value, secrets: &[String]) -> (bool, bool) {
    match value {
        Value::String(text) => {
            if text.trim().starts_with(ENC_V1_PREFIX) {
                for secret in secrets {
                    if let Some(plain) = decrypt_enc_v1_with_secret(text, secret) {
                        *text = plain;
                        return (true, true);
                    }
                }
                (false, true)
            } else {
                (true, false)
            }
        }
        Value::Array(items) => {
            let mut all_ok = true;
            let mut saw_enc = false;
            for item in items {
                let (ok, enc) = decrypt_enc_v1_fields(item, secrets);
                all_ok &= ok;
                saw_enc |= enc;
            }
            (all_ok, saw_enc)
        }
        Value::Object(map) => {
            let mut all_ok = true;
            let mut saw_enc = false;
            for val in map.values_mut() {
                let (ok, enc) = decrypt_enc_v1_fields(val, secrets);
                all_ok &= ok;
                saw_enc |= enc;
            }
            (all_ok, saw_enc)
        }
        _ => (true, false),
    }
}

/// 从单个 JSON 字符串/对象提取账号列表（支持 `.zsb` 加密包、明文导出包、数组、单对象）。
pub(crate) fn extract_bundle_accounts(
    raw: &Value,
    bundle_password: Option<&str>,
) -> Result<Vec<Value>, String> {
    let opened = if is_sealed_bundle(raw) {
        open_sealed_bundle(raw, bundle_password.unwrap_or(""))?
    } else {
        raw.clone()
    };
    if is_plain_bundle(&opened) {
        return Ok(opened
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default());
    }
    if let Some(list) = opened.as_array() {
        return Ok(list.clone());
    }
    if let Some(list) = opened.get("accounts").and_then(Value::as_array) {
        return Ok(list.clone());
    }
    if opened.is_object() {
        return Ok(vec![opened]);
    }
    Err("无法识别的账号包 JSON 结构".to_owned())
}

fn infer_record_provider(record: &Value, fallback: &str) -> String {
    for key in ["provider", "region", "edition", "channel"] {
        if let Some(raw) = record.get(key).and_then(Value::as_str) {
            let lower = raw.trim().to_ascii_lowercase();
            if matches!(lower.as_str(), "zcode-intl" | "intl" | "international") {
                return "zcode-intl".to_owned();
            }
            if matches!(lower.as_str(), "zcode" | "cn" | "china") {
                return "zcode".to_owned();
            }
        }
    }
    let endpoint = record
        .get("baseUrl")
        .or_else(|| record.get("base_url"))
        .or_else(|| record.get("endpoint"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if endpoint.contains("z.ai") || endpoint.contains("api.z.ai") {
        return "zcode-intl".to_owned();
    }
    if endpoint.contains("bigmodel.cn") {
        return "zcode".to_owned();
    }
    fallback.to_owned()
}

fn record_string(record: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(val) = record.get(*key).and_then(Value::as_str) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    String::new()
}

fn candidate_dirs(provider: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    for env_key in ["ZCODE_SWITCH_DIR", "ZCODE_SWITCH_HOME"] {
        if let Ok(raw) = std::env::var(env_key) {
            let path = PathBuf::from(raw.trim());
            if path.is_absolute() && path.is_dir() && !dirs.contains(&path) {
                dirs.push(path);
            }
        }
    }
    let subdirs = if provider == "zcode-intl" {
        [
            ".zcode-switch/intl",
            ".zcode-switch",
            ".zcode/intl",
            ".config/zcode-switch",
        ]
    } else {
        [
            ".zcode-switch/cn",
            ".zcode-switch",
            ".zcode",
            ".config/zcode-switch",
        ]
    };
    for home in candidate_homes() {
        for sub in subdirs {
            let path = home.join(sub);
            if path.is_dir() && !dirs.contains(&path) {
                dirs.push(path);
            }
        }
    }
    dirs
}

fn collect_candidate_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(ext.as_str(), "json" | "zsb") {
            let meta_ok = entry
                .metadata()
                .map(|m| m.len() <= MAX_SCAN_FILE_BYTES)
                .unwrap_or(false);
            if meta_ok {
                files.push(path);
            }
        }
    }
    files.sort();
    files
}

/// 扫描本机 `zcode-switch` 目录，返回脱敏后的候选账号列表。
pub(crate) fn scan_zcode_switch(provider: &str) -> ZcodeScanReport {
    let target_provider = if provider == "zcode-intl" {
        "zcode-intl"
    } else {
        "zcode"
    };
    let dirs = candidate_dirs(target_provider);
    if dirs.is_empty() {
        return ZcodeScanReport {
            found: false,
            provider: target_provider.to_owned(),
            directory: String::new(),
            total: 0,
            importable_count: 0,
            accounts: Vec::new(),
            reason: "未在本机找到 zcode-switch 数据目录（~/.zcode-switch）".to_owned(),
        };
    }

    let secrets = candidate_enc_v1_secrets();
    let mut accounts = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    let mut first_dir = String::new();

    for dir in dirs {
        if first_dir.is_empty() {
            first_dir = dir.display().to_string();
        }
        for file in collect_candidate_files(&dir) {
            let Ok(bytes) = std::fs::read(&file) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
                continue;
            };
            let file_name = file
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("unknown")
                .to_owned();
            if is_sealed_bundle(&parsed) {
                let id = format!("sealed:{file_name}");
                if seen_ids.insert(id.clone()) {
                    accounts.push(ZcodeScanAccount {
                        id,
                        provider: target_provider.to_owned(),
                        name: file_name.clone(),
                        email: String::new(),
                        source_file: file_name,
                        encrypted: true,
                        decryptable: false,
                        importable: false,
                        reason: "加密导出包（.zsb），请使用凭证文件导入并输入口令".to_owned(),
                        raw_record: json!({}),
                    });
                }
                continue;
            }
            let Ok(records) = extract_bundle_accounts(&parsed, None) else {
                continue;
            };
            for (idx, mut record) in records.into_iter().enumerate() {
                if !record.is_object() {
                    continue;
                }
                let detected_provider = infer_record_provider(&record, target_provider);
                let raw_id = record_string(&record, &["id", "accountId", "account_id", "uid"]);
                let email = record_string(&record, &["email", "userEmail", "username"]);
                let name = record_string(&record, &["name", "label", "nickname", "displayName"]);
                let display_name = if !name.is_empty() {
                    name
                } else if !email.is_empty() {
                    email.clone()
                } else {
                    format!("{file_name} #{idx}")
                };
                let stable_id = if !raw_id.is_empty() {
                    format!("{file_name}:{raw_id}")
                } else {
                    format!("{file_name}:{idx}")
                };
                if !seen_ids.insert(stable_id.clone()) {
                    continue;
                }
                let (decrypt_ok, saw_enc) = decrypt_enc_v1_fields(&mut record, &secrets);
                let (importable, reason) = if detected_provider != target_provider {
                    (
                        false,
                        format!("属于 {detected_provider}，与当前所选提供商不匹配"),
                    )
                } else if saw_enc && !decrypt_ok {
                    (
                        false,
                        "包含本机无法解密的 enc:v1 密文字段（请设置 ZCODE_CREDENTIAL_SECRET）"
                            .to_owned(),
                    )
                } else {
                    (true, String::new())
                };
                accounts.push(ZcodeScanAccount {
                    id: stable_id,
                    provider: detected_provider,
                    name: display_name,
                    email,
                    source_file: file_name.clone(),
                    encrypted: saw_enc,
                    decryptable: !saw_enc || decrypt_ok,
                    importable,
                    reason,
                    raw_record: if importable { record } else { json!({}) },
                });
            }
        }
    }

    let importable_count = accounts.iter().filter(|item| item.importable).count();
    let total = accounts.len();
    ZcodeScanReport {
        found: true,
        provider: target_provider.to_owned(),
        directory: first_dir,
        total,
        importable_count,
        accounts,
        reason: if total == 0 {
            "目录存在但未发现可识别的账号导出文件".to_owned()
        } else {
            String::new()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::Aead;

    fn seal_test_bundle(payload: &Value, password: &str) -> Value {
        let salt = b"0123456789abcdef";
        let nonce_bytes = [7u8; 12];
        let iters = 1_000u32;
        let mut key = [0u8; 32];
        ring::pbkdf2::derive(
            ring::pbkdf2::PBKDF2_HMAC_SHA256,
            NonZeroU32::new(iters).unwrap(),
            salt,
            password.as_bytes(),
            &mut key,
        );
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let plain = serde_json::to_vec(payload).unwrap();
        let mut combined = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plain.as_slice())
            .unwrap();
        let tag_bytes = combined.split_off(combined.len() - 16);
        json!({
            "format": SEALED_BUNDLE_FORMAT,
            "kdf": {
                "algo": "pbkdf2-hmac-sha256",
                "iters": iters,
                "salt": B64_STD.encode(salt),
            },
            "cipher": {
                "algo": "aes-256-gcm",
                "nonce": B64_STD.encode(nonce_bytes),
                "tag": B64_STD.encode(tag_bytes),
                "data": B64_STD.encode(combined),
            }
        })
    }

    fn encrypt_enc_v1(plain: &str, secret: &str) -> String {
        let key = Sha256::digest(secret.as_bytes());
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let nonce_bytes = [3u8; 12];
        let mut combined = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plain.as_bytes())
            .unwrap();
        let tag = combined.split_off(combined.len() - 16);
        format!(
            "{ENC_V1_PREFIX}{}.{}.{}",
            B64_STD.encode(nonce_bytes),
            B64_STD.encode(tag),
            B64_STD.encode(combined)
        )
    }

    #[test]
    fn sealed_bundle_roundtrip_and_wrong_password() {
        let payload = json!({
            "format": PLAIN_BUNDLE_FORMAT,
            "accounts": [{"id": "acc-1", "email": "u@example.com", "token": "tok-1"}]
        });
        let sealed = seal_test_bundle(&payload, "s3cret-pass");
        assert!(is_sealed_bundle(&sealed));

        let opened = open_sealed_bundle(&sealed, "s3cret-pass").unwrap();
        assert!(is_plain_bundle(&opened));
        let accounts = extract_bundle_accounts(&sealed, Some("s3cret-pass")).unwrap();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0]["email"], "u@example.com");

        assert!(open_sealed_bundle(&sealed, "").is_err());
        assert!(open_sealed_bundle(&sealed, "wrong-pass").is_err());
    }

    #[test]
    fn decrypt_enc_v1_fields_handles_nested_values() {
        let secret = "unit-test-secret";
        let mut val = json!({
            "token": encrypt_enc_v1("plain-token", secret),
            "nested": [encrypt_enc_v1("nested-secret", secret), "keep-me"],
        });
        let (ok, saw_enc) = decrypt_enc_v1_fields(&mut val, &[secret.to_owned()]);
        assert!(ok);
        assert!(saw_enc);
        assert_eq!(val["token"], "plain-token");
        assert_eq!(val["nested"][0], "nested-secret");
        assert_eq!(val["nested"][1], "keep-me");
    }

    #[test]
    fn plain_bundle_and_single_record_extraction() {
        let plain = json!({
            "format": PLAIN_BUNDLE_FORMAT,
            "accounts": [{"id": "1"}, {"id": "2"}]
        });
        assert_eq!(extract_bundle_accounts(&plain, None).unwrap().len(), 2);
        let single = json!({"token": "abc", "provider": "zcode-intl"});
        assert_eq!(extract_bundle_accounts(&single, None).unwrap().len(), 1);
        assert_eq!(infer_record_provider(&single, "zcode"), "zcode-intl");
    }
}
