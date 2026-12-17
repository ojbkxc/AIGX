//! Offline metadata inspection of a bounded Agent2API provider WASM ZIP.
use std::{
    collections::{BTreeMap, HashSet},
    io::{Cursor, Read},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

pub(crate) const MAX_PACKAGE_BYTES: usize = 24 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 32 * 1024;
const MAX_WASM_BYTES: u64 = 16 * 1024 * 1024;
const MAX_DECLARED_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 128;
const TARGET: &str = "wasm32-unknown-unknown";
const WASM_V1_HEADER: [u8; 8] = *b"\0asm\x01\0\0\0";

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Finding {
    InvalidArchive,
    UnsupportedArchiveLayout,
    TooManyEntries,
    DuplicateEntry,
    InvalidEntryPath,
    NonRegularEntry,
    ArchiveDeclaresTooMuchData,
    UiNotSupported,
    MissingPack,
    InvalidPack,
    MissingPermissions,
    InvalidPermissions,
    UnsupportedProtocol,
    UnsupportedAbi,
    UnsupportedProviderCategory,
    InvalidProvider,
    UnsupportedTarget,
    InvalidWasmPath,
    MissingWasmEntry,
    InvalidWasmHeader,
    WasmTooLarge,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum ExpectedDigest {
    NotSupplied,
    Matched,
    Mismatch,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum Layout {
    NotChecked,
    Rejected,
    Recognized,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Inspection {
    sha256: String,
    expected_digest: ExpectedDigest,
    layout: Layout,
    pack: Option<Pack>,
    permissions: Option<Permissions>,
    findings: Vec<Finding>,
}

#[derive(Debug, Deserialize, Serialize)]
struct Pack {
    id: String,
    version: String,
    protocol: u64,
    #[serde(default)]
    provider_category: Option<String>,
    providers: Vec<Provider>,
    entry: BTreeMap<String, String>,
    #[serde(default, skip_serializing)]
    ui: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize, Serialize)]
struct Provider {
    id: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct Permissions {
    abi: u64,
    requires: Vec<String>,
    origins: Vec<String>,
    #[serde(default)]
    helpers: Vec<String>,
    #[serde(default)]
    memory_mib: Option<u64>,
    #[serde(default)]
    concurrency: Option<u64>,
    #[serde(default)]
    concurrency_hard_limit: Option<u64>,
    // Preserve evidence of other permission-bearing declarations without
    // returning free-form content that the preview has not validated.
    #[serde(flatten, skip_serializing)]
    additional: BTreeMap<String, serde_json::Value>,
    #[serde(skip_deserializing)]
    additional_fields: Vec<String>,
}

pub(crate) fn parse_expected_digest(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64 {
        return None;
    }
    let mut digest = [0; 32];
    hex::decode_to_slice(value, &mut digest).ok()?;
    Some(digest)
}

pub(crate) fn inspect(bytes: &[u8], expected: Option<[u8; 32]>) -> Option<Inspection> {
    if bytes.len() > MAX_PACKAGE_BYTES {
        return None;
    }
    let hash: [u8; 32] = Sha256::digest(bytes).into();
    let mut result = Inspection {
        sha256: hex::encode(hash),
        expected_digest: match expected {
            None => ExpectedDigest::NotSupplied,
            Some(expected) if expected == hash => ExpectedDigest::Matched,
            Some(_) => ExpectedDigest::Mismatch,
        },
        layout: Layout::NotChecked,
        pack: None,
        permissions: None,
        findings: Vec::new(),
    };
    if !matches!(result.expected_digest, ExpectedDigest::Mismatch) {
        match inspect_layout(bytes, &mut result) {
            Ok(()) => result.layout = Layout::Recognized,
            Err(finding) => {
                result.layout = Layout::Rejected;
                result.findings.push(finding);
            }
        }
    }
    Some(result)
}

// The ZIP 2.6 reader indexes by name and can hide exact duplicates. Read
// the bounded classic ZIP footer before asking it to allocate a directory,
// and compare the declared count to the indexed count. ZIP64, split ZIP,
// prefixed executables and additional trailing records aren't accepted here.
fn classic_entry_count(bytes: &[u8]) -> Result<usize, Finding> {
    let start = bytes.len().saturating_sub(22 + u16::MAX as usize);
    let tail = bytes.get(start..).ok_or(Finding::InvalidArchive)?;
    for (relative, signature) in tail.windows(4).enumerate().rev() {
        if signature != b"PK\x05\x06" {
            continue;
        }
        let offset = start + relative;
        let Some(end) = bytes.get(offset..offset + 22) else {
            continue;
        };
        let u16_at = |i| u16::from_le_bytes([end[i], end[i + 1]]);
        let u32_at = |i| u32::from_le_bytes([end[i], end[i + 1], end[i + 2], end[i + 3]]);
        if offset + 22 + usize::from(u16_at(20)) != bytes.len() {
            continue;
        }
        let count = usize::from(u16_at(10));
        let size = u32_at(12) as usize;
        let dir = u32_at(16) as usize;
        if u16_at(4) != 0
            || u16_at(6) != 0
            || usize::from(u16_at(8)) != count
            || count == usize::from(u16::MAX)
            || dir.checked_add(size) != Some(offset)
            || !bytes.starts_with(b"PK\x03\x04")
        {
            return Err(Finding::UnsupportedArchiveLayout);
        }
        return if count > MAX_ENTRIES {
            Err(Finding::TooManyEntries)
        } else {
            Ok(count)
        };
    }
    Err(Finding::InvalidArchive)
}

fn inspect_layout(bytes: &[u8], result: &mut Inspection) -> Result<(), Finding> {
    let declared = classic_entry_count(bytes)?;
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| Finding::InvalidArchive)?;
    if archive.len() != declared {
        return Err(Finding::DuplicateEntry);
    }
    let mut seen = HashSet::new();
    let mut total = 0_u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index_raw(index)
            .map_err(|_| Finding::InvalidArchive)?;
        let name = archive_path(entry.name()).ok_or(Finding::InvalidEntryPath)?;
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(Finding::DuplicateEntry);
        }
        // Mode bits, if recorded, must describe a regular file or directory.
        if entry
            .unix_mode()
            .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o040000 | 0o100000))
        {
            return Err(Finding::NonRegularEntry);
        }
        if name
            .split('/')
            .next()
            .is_some_and(|p| p.eq_ignore_ascii_case("ui"))
        {
            return Err(Finding::UiNotSupported);
        }
        total = total
            .checked_add(entry.size())
            .filter(|&size| size <= MAX_DECLARED_BYTES)
            .ok_or(Finding::ArchiveDeclaresTooMuchData)?;
    }
    let pack: Pack = read_manifest(
        &mut archive,
        "pack.json",
        Finding::MissingPack,
        Finding::InvalidPack,
    )?;
    let mut permissions: Permissions = read_manifest(
        &mut archive,
        "wasm.json",
        Finding::MissingPermissions,
        Finding::InvalidPermissions,
    )?;
    if !valid_id(&pack.id)
        || pack.version.is_empty()
        || pack.version.len() > 128
        || !pack
            .version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
    {
        return Err(Finding::InvalidPack);
    }
    if pack.providers.len() != 1 || !valid_id(&pack.providers[0].id) {
        return Err(Finding::InvalidProvider);
    }
    if [
        &permissions.requires,
        &permissions.origins,
        &permissions.helpers,
    ]
    .into_iter()
    .any(|rows| rows.len() > 96 || rows.iter().any(|row| row.len() > 1024))
        || permissions.additional.len() > 32
        || permissions.additional.keys().any(|key| key.len() > 96)
    {
        return Err(Finding::InvalidPermissions);
    }
    permissions.additional_fields = permissions.additional.keys().cloned().collect();
    permissions.additional.clear();
    result.pack = Some(pack);
    result.permissions = Some(permissions);
    let pack = result.pack.as_ref().ok_or(Finding::InvalidPack)?;
    let permissions = result
        .permissions
        .as_ref()
        .ok_or(Finding::InvalidPermissions)?;
    if pack.protocol != 1 {
        return Err(Finding::UnsupportedProtocol);
    }
    if permissions.abi != 1 {
        return Err(Finding::UnsupportedAbi);
    }
    if !matches!(
        pack.provider_category.as_deref(),
        None | Some("agent" | "web")
    ) {
        return Err(Finding::UnsupportedProviderCategory);
    }
    if pack.ui.is_some() {
        return Err(Finding::UiNotSupported);
    }
    let Some(wasm_path) = pack.entry.get(TARGET).filter(|_| pack.entry.len() == 1) else {
        return Err(Finding::UnsupportedTarget);
    };
    if archive_path(wasm_path) != Some(wasm_path.as_str()) || !wasm_path.ends_with(".wasm") {
        return Err(Finding::InvalidWasmPath);
    }
    let mut wasm = archive
        .by_name(wasm_path)
        .map_err(|_| Finding::MissingWasmEntry)?;
    if wasm.is_dir() {
        return Err(Finding::MissingWasmEntry);
    }
    if wasm.size() > MAX_WASM_BYTES {
        return Err(Finding::WasmTooLarge);
    }
    let mut header = [0_u8; 8];
    wasm.read_exact(&mut header)
        .map_err(|_| Finding::InvalidWasmHeader)?;
    if header != WASM_V1_HEADER {
        return Err(Finding::InvalidWasmHeader);
    }
    Ok(())
}

fn archive_path(raw: &str) -> Option<&str> {
    let path = raw.strip_suffix('/').unwrap_or(raw);
    if path.is_empty()
        || path.len() > 240
        || path.split('/').any(|part| {
            part.is_empty()
                || part == "."
                || part == ".."
                || part.trim() != part
                || part.ends_with('.')
                || part
                    .chars()
                    .any(|ch| ch.is_control() || matches!(ch, '\\' | ':'))
        })
    {
        return None;
    }
    Some(path)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn read_manifest<T: serde::de::DeserializeOwned>(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    name: &str,
    missing: Finding,
    invalid: Finding,
) -> Result<T, Finding> {
    let Ok(mut entry) = archive.by_name(name) else {
        return Err(missing);
    };
    let declared = entry.size();
    if entry.is_dir() || declared > MAX_MANIFEST_BYTES as u64 {
        return Err(invalid);
    }
    let mut bytes = Vec::new();
    if entry
        .by_ref()
        .take(MAX_MANIFEST_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 != declared
    {
        return Err(invalid);
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const PACK: &[u8] = br#"{"id":"fixture","version":"1.2.3","protocol":1,"providers":[{"id":"fixture"}],"entry":{"wasm32-unknown-unknown":"fixture.wasm"}}"#;
    const PERMISSIONS: &[u8] = br#"{"abi":1,"requires":["clock.v1"],"origins":[],"verified":true}"#;

    fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, contents) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(contents).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn checks_exact_hash_and_preserves_untrusted_permission_declarations() {
        let bytes = archive(&[
            ("pack.json", PACK),
            ("wasm.json", PERMISSIONS),
            ("fixture.wasm", &WASM_V1_HEADER),
        ]);
        let digest: [u8; 32] = Sha256::digest(&bytes).into();
        let verified = inspect(&bytes, Some(digest)).unwrap();
        assert_eq!(verified.sha256, hex::encode(digest));
        assert!(matches!(verified.expected_digest, ExpectedDigest::Matched));
        assert!(matches!(verified.layout, Layout::Recognized));
        let permissions = verified.permissions.unwrap();
        assert_eq!(permissions.requires, ["clock.v1"]);
        assert_eq!(permissions.additional_fields, ["verified"]);
        assert!(matches!(
            inspect(&bytes, Some([0; 32])).unwrap().layout,
            Layout::NotChecked
        ));
    }

    #[test]
    fn rejects_wrong_abi_and_unrecognized_wasm_header() {
        let invalid_abi = br#"{"abi":2,"requires":[],"origins":[]}"#;
        let bytes = archive(&[
            ("pack.json", PACK),
            ("wasm.json", invalid_abi),
            ("fixture.wasm", &WASM_V1_HEADER),
        ]);
        assert_eq!(
            inspect(&bytes, None).unwrap().findings,
            [Finding::UnsupportedAbi]
        );
        let bytes = archive(&[
            ("pack.json", PACK),
            ("wasm.json", PERMISSIONS),
            ("fixture.wasm", b"inert data"),
        ]);
        assert_eq!(
            inspect(&bytes, None).unwrap().findings,
            [Finding::InvalidWasmHeader]
        );
    }

    #[test]
    fn rejects_forbidden_layout_and_limits_manifest_output() {
        let bytes = archive(&[("UI/index.html", b"fixture")]);
        assert_eq!(
            inspect(&bytes, None).unwrap().findings,
            [Finding::UiNotSupported]
        );
        let oversized = vec![b' '; MAX_MANIFEST_BYTES + 1];
        let bytes = archive(&[("pack.json", &oversized)]);
        assert_eq!(
            inspect(&bytes, None).unwrap().findings,
            [Finding::InvalidPack]
        );
        assert!(archive_path("nested/fixture.wasm").is_some());
        assert!(archive_path("nested//fixture.wasm").is_none());
        assert!(parse_expected_digest("not a digest").is_none());
    }
}
