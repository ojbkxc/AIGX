//! Offline metadata inspection of bounded Agent2API archives.
use std::{
    collections::{BTreeMap, HashSet},
    io::{Cursor, Read},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

#[cfg(feature = "sqlite-kv")]
pub(crate) mod account_registry;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod artifacts;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod catalog_runtime;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod center;
pub(crate) mod checkin;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod checkin_batch;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod checkin_platform;
pub(crate) mod checkin_runtime;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod checkin_settings;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod codearts_preview;
pub(crate) mod installed_script_check;
mod local_collector;
#[cfg(all(test, feature = "sqlite-kv"))]
mod login_attempt_fixture;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod login_loopback;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod login_runtime;
pub(crate) mod magpie_catalog;
pub(crate) mod magpie_provenance;
#[cfg(all(test, feature = "sqlite-kv"))]
mod model_draft_fixture;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod provider_accounts;
pub(crate) mod provider_member;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod receipts;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod runner_install;
mod scheduled_task;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod script_inventory;
pub(crate) mod source_match;
pub(crate) mod task_calendar;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod task_plugins;
pub(crate) mod wasm_attestation;
pub(crate) mod zcode_import;

type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;

#[derive(Clone, Copy)]
pub(crate) enum PackageKind {
    ProviderWasm,
    ScheduledTask,
    LocalCollector,
}

impl PackageKind {
    pub(crate) fn max_bytes(self) -> usize {
        match self {
            Self::ProviderWasm => 24 * 1024 * 1024,
            Self::ScheduledTask => 2 * 1024 * 1024,
            Self::LocalCollector => 16 * 1024 * 1024,
        }
    }

    fn max_declared_bytes(self) -> u64 {
        match self {
            Self::ProviderWasm => 32 * 1024 * 1024,
            Self::ScheduledTask => 8 * 1024 * 1024,
            Self::LocalCollector => 24 * 1024 * 1024,
        }
    }
}

const MAX_MANIFEST_BYTES: usize = 32 * 1024;
pub(crate) const MAX_WASM_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 128;
pub(crate) const TARGET: &str = "wasm32-unknown-unknown";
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
    MissingTaskScript,
    AmbiguousTaskLayout,
    AmbiguousCollectorLayout,
    UnsupportedCollectorCapability,
    TaskScriptTooLarge,
    InvalidTaskHeader,
    InvalidTaskPack,
    ConflictingTaskManifest,
    TaskIdentityMismatch,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum ExpectedDigest {
    NotSupplied,
    Matched,
    Mismatch,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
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
    #[serde(skip_serializing_if = "Option::is_none")]
    scheduled_task: Option<scheduled_task::TaskPreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_collector: Option<local_collector::CollectorPreview>,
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

pub(crate) const TASK_SCRIPT_MAX_BYTES: usize = scheduled_task::MAX_SCRIPT_BYTES as usize;

/// Test-harness-only override allowing `http://127.0.0.1:<port>/...` and
/// `http://localhost:<port>/...` plugin sources when the real-backend e2e run
/// explicitly opts in. Release builds and the default path keep strict HTTPS.
pub(crate) fn e2e_loopback_source_enabled() -> bool {
    cfg!(debug_assertions)
        && std::env::var("AIGX_E2E_LOOPBACK_PLUGIN_SOURCE")
            .ok()
            .as_deref()
            == Some("1")
}

/// Whether a parsed URL is an explicit loopback HTTP source URL eligible for
/// the e2e override. Paths are unrestricted; credentials, fragments, missing
/// ports and any non-loopback host stay rejected.
pub(crate) fn is_e2e_loopback_http_url(parsed: &url::Url) -> bool {
    if parsed.scheme() != "http"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || parsed.port().is_none()
    {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        _ => false,
    }
}

/// Read one bounded JSON manifest entry from an archive that already passed
/// the checked layout/count validation.
#[cfg(feature = "sqlite-kv")]
pub(crate) fn read_json_entry(
    bytes: &[u8],
    kind: PackageKind,
    name: &str,
) -> Option<serde_json::Value> {
    let mut archive = open_checked_archive(bytes, kind.max_declared_bytes()).ok()?;
    read_manifest(
        &mut archive,
        name,
        Finding::MissingPack,
        Finding::InvalidPack,
    )
    .ok()
}

fn inspection_for_bytes(bytes: &[u8], expected: Option<[u8; 32]>) -> Inspection {
    let hash: [u8; 32] = Sha256::digest(bytes).into();
    Inspection {
        sha256: hex::encode(hash),
        expected_digest: match expected {
            None => ExpectedDigest::NotSupplied,
            Some(expected) if expected == hash => ExpectedDigest::Matched,
            Some(_) => ExpectedDigest::Mismatch,
        },
        layout: Layout::NotChecked,
        pack: None,
        permissions: None,
        scheduled_task: None,
        local_collector: None,
        findings: Vec::new(),
    }
}

pub(crate) fn inspect_task_script(bytes: &[u8], expected: Option<[u8; 32]>) -> Option<Inspection> {
    if bytes.len() > TASK_SCRIPT_MAX_BYTES {
        return None;
    }
    let mut result = inspection_for_bytes(bytes, expected);
    if !matches!(result.expected_digest, ExpectedDigest::Mismatch) {
        match scheduled_task::inspect_script(bytes) {
            Ok(task) => {
                result.layout = Layout::Recognized;
                result.scheduled_task = Some(task);
            }
            Err(finding) => {
                result.layout = Layout::Rejected;
                result.findings.push(finding);
            }
        }
    }
    Some(result)
}

pub(crate) fn inspect(
    bytes: &[u8],
    expected: Option<[u8; 32]>,
    kind: PackageKind,
) -> Option<Inspection> {
    if bytes.len() > kind.max_bytes() {
        return None;
    }
    let mut result = inspection_for_bytes(bytes, expected);
    if !matches!(result.expected_digest, ExpectedDigest::Mismatch) {
        let inspected = open_checked_archive(bytes, kind.max_declared_bytes()).and_then(
            |mut archive| match kind {
                PackageKind::ProviderWasm => inspect_provider(&mut archive, &mut result),
                PackageKind::ScheduledTask => {
                    result.scheduled_task = Some(scheduled_task::inspect(&mut archive)?);
                    Ok(())
                }
                PackageKind::LocalCollector => {
                    result.local_collector = Some(local_collector::inspect(&mut archive)?);
                    Ok(())
                }
            },
        );
        match inspected {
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

fn open_checked_archive(bytes: &[u8], max_declared_bytes: u64) -> Result<Archive<'_>, Finding> {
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
            .filter(|&size| size <= max_declared_bytes)
            .ok_or(Finding::ArchiveDeclaresTooMuchData)?;
    }
    Ok(archive)
}

fn inspect_provider(archive: &mut Archive<'_>, result: &mut Inspection) -> Result<(), Finding> {
    let pack: Pack = read_manifest(
        archive,
        "pack.json",
        Finding::MissingPack,
        Finding::InvalidPack,
    )?;
    let mut permissions: Permissions = read_manifest(
        archive,
        "wasm.json",
        Finding::MissingPermissions,
        Finding::InvalidPermissions,
    )?;
    if !valid_id(&pack.id) || !valid_version(&pack.version) {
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
    check_wasm_entry(archive, wasm_path)
}

fn check_wasm_entry(archive: &mut Archive<'_>, wasm_path: &str) -> Result<(), Finding> {
    if archive_path(wasm_path) != Some(wasm_path) || !wasm_path.ends_with(".wasm") {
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

pub(crate) fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 128
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
}

fn read_manifest<T: serde::de::DeserializeOwned>(
    archive: &mut Archive<'_>,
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

    fn inspect(bytes: &[u8], expected: Option<[u8; 32]>) -> Option<Inspection> {
        super::inspect(bytes, expected, PackageKind::ProviderWasm)
    }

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
    fn loopback_source_override_only_accepts_explicit_local_http_ports() {
        for raw in [
            "http://127.0.0.1:8080/catalog.json",
            "http://localhost:18080/package.zip",
        ] {
            let parsed = url::Url::parse(raw).unwrap();
            assert!(is_e2e_loopback_http_url(&parsed), "{raw}");
        }
        for raw in [
            "http://127.0.0.1/catalog.json",
            "http://localhost/catalog.json",
            "http://127.0.0.2:8080/catalog.json",
            "http://user@127.0.0.1:8080/catalog.json",
            "http://127.0.0.1:8080/catalog.json#fragment",
            "http://localhost.evil.test:8080/catalog.json",
            "http://[::1]:8080/catalog.json",
            "https://127.0.0.1:8080/catalog.json",
            "https://localhost:8080/catalog.json",
        ] {
            let parsed = url::Url::parse(raw).unwrap();
            assert!(!is_e2e_loopback_http_url(&parsed), "{raw}");
        }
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
    fn pinned_provider_preview_hashes_the_entire_member_without_a_grant() {
        let mut module = WASM_V1_HEADER.to_vec();
        module.extend_from_slice(&[0, 2, 1, b'x']);
        let bytes = archive(&[
            ("pack.json", PACK),
            ("wasm.json", PERMISSIONS),
            ("fixture.wasm", &module),
        ]);
        let digest = Sha256::digest(&bytes).into();
        for pin in [None, Some([0; 32])] {
            assert!(provider_member::evidence(&inspect(&bytes, pin).unwrap(), &bytes).is_none());
        }
        let evidence = provider_member::evidence(&inspect(&bytes, Some(digest)).unwrap(), &bytes)
            .expect("pinned, recognized provider archive");
        let view = serde_json::to_value(evidence).unwrap();
        assert_eq!(view["bytes"], module.len());
        assert_eq!(view["sha256"], hex::encode(Sha256::digest(&module)));
        assert_eq!(view["archiveSha256"], hex::encode(digest));
        assert_eq!(view["entry"], "fixture.wasm");
        assert_eq!(view["provenance"], "administrator_supplied_archive_digest");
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
    const TASK_SCRIPT: &[u8] = br#"/* @agent2api-task-plugin
{"id":"fixture-task","name":"Fixture","version":"1.2.3","defaultCron":"0 12 * * *",
"defaultTimezone":"UTC","defaultTimeout":30,"permissions":{"domains":["example.test"],"notify":false,"captcha":true,"extra":"ignored"},
"fields":[{"key":"fixture","defaultValue":"private fixture value"}],"actions":[],"statusFields":[],"newField":{"value":"never returned"}}
*/
// A fixture only. Source text is never evaluated or returned.
"#;

    #[test]
    fn task_script_and_zip_share_metadata_but_never_sniff_or_share_digest() {
        let zip = archive(&[("script.js", TASK_SCRIPT)]);
        let raw_sha: [u8; 32] = Sha256::digest(TASK_SCRIPT).into();
        let zip_sha: [u8; 32] = Sha256::digest(&zip).into();
        let raw = inspect_task_script(TASK_SCRIPT, Some(raw_sha)).unwrap();
        let packed = super::inspect(&zip, Some(zip_sha), PackageKind::ScheduledTask).unwrap();
        assert!(matches!(raw.layout, Layout::Recognized));
        assert!(matches!(packed.layout, Layout::Recognized));
        assert!(matches!(raw.expected_digest, ExpectedDigest::Matched));
        assert!(matches!(packed.expected_digest, ExpectedDigest::Matched));
        assert_ne!(raw.sha256, packed.sha256);
        assert_eq!(raw.sha256, hex::encode(raw_sha));
        assert_eq!(packed.sha256, hex::encode(zip_sha));
        assert_eq!(
            serde_json::to_value(raw.scheduled_task).unwrap(),
            serde_json::to_value(packed.scheduled_task).unwrap()
        );
        let mismatch = inspect_task_script(TASK_SCRIPT, Some(zip_sha)).unwrap();
        assert!(matches!(mismatch.layout, Layout::NotChecked));
        assert!(mismatch.scheduled_task.is_none());
        for bytes in [&zip[..], &b"/* @agent2api-task-plugin invalid */"[..]] {
            assert!(matches!(
                inspect_task_script(bytes, None).unwrap().layout,
                Layout::Rejected
            ));
        }
        for bytes in [TASK_SCRIPT, &zip[..zip.len() - 1]] {
            assert!(matches!(
                super::inspect(bytes, None, PackageKind::ScheduledTask)
                    .unwrap()
                    .layout,
                Layout::Rejected
            ));
        }
        let bom = [&b"\xef\xbb\xbf"[..], TASK_SCRIPT].concat();
        assert!(matches!(
            inspect_task_script(&bom, None).unwrap().layout,
            Layout::Recognized
        ));
        let shebang = [&b"#!/usr/bin/env js\n"[..], TASK_SCRIPT].concat();
        assert!(matches!(
            inspect_task_script(&shebang, None).unwrap().layout,
            Layout::Rejected
        ));
        assert!(inspect_task_script(&vec![b' '; TASK_SCRIPT_MAX_BYTES + 1], None).is_none());
    }

    #[test]
    fn scheduled_task_preview_reports_declarations_only_with_exact_digest() {
        let bytes = archive(&[("script.js", TASK_SCRIPT), ("pack.json", br#"{
            "id":"fixture-task","version":"1.2.3","category":"scheduled_task","target":"task-script",
            "entry":"script.js","signature":{"value":"untrusted signature"}
        }"#)]);
        let digest = Sha256::digest(&bytes).into();
        let result = super::inspect(&bytes, Some(digest), PackageKind::ScheduledTask).unwrap();
        assert!(matches!(result.expected_digest, ExpectedDigest::Matched));
        assert!(matches!(result.layout, Layout::Recognized));
        let json = serde_json::to_value(result).unwrap();
        let task = &json["scheduledTask"];
        assert_eq!(task["permissions"]["captcha"], true);
        assert_eq!(task["fieldCount"], 1);
        assert_eq!(task["signatureDeclared"], true);
        assert_eq!(task["additionalFields"][0], "newField");
        let serialized = json.to_string();
        for raw in [
            "private fixture value",
            "never returned",
            "untrusted signature",
        ] {
            assert!(!serialized.contains(raw));
        }
        let mismatch = super::inspect(&bytes, Some([0; 32]), PackageKind::ScheduledTask).unwrap();
        assert!(matches!(mismatch.layout, Layout::NotChecked));
        assert!(mismatch.scheduled_task.is_none());
        assert!(matches!(
            inspect(&bytes, None).unwrap().layout,
            Layout::Rejected
        ));
        let no_pack = archive(&[("plugin.js", TASK_SCRIPT)]);
        assert!(matches!(
            super::inspect(&no_pack, None, PackageKind::ScheduledTask)
                .unwrap()
                .layout,
            Layout::Recognized
        ));
    }

    #[test]
    fn scheduled_task_rejects_ambiguous_layout_conflicting_id_and_limits() {
        let check = |bytes: &[u8]| super::inspect(bytes, None, PackageKind::ScheduledTask).unwrap();
        let ambiguous = archive(&[("script.js", TASK_SCRIPT), ("plugin.js", TASK_SCRIPT)]);
        assert_eq!(check(&ambiguous).findings, [Finding::AmbiguousTaskLayout]);
        let mixed = archive(&[("script.js", TASK_SCRIPT), ("wasm.json", b"{}")]);
        assert_eq!(check(&mixed).findings, [Finding::AmbiguousTaskLayout]);
        let different = archive(&[
            ("script.js", TASK_SCRIPT),
            (
                "pack.json",
                br#"{
            "id":"another","version":"1.2.3","category":"scheduled_task","target":"task-script"
        }"#,
            ),
        ]);
        assert_eq!(check(&different).findings, [Finding::TaskIdentityMismatch]);
        let long = vec![b' '; 256 * 1024 + 1];
        assert_eq!(
            check(&archive(&[("script.js", &long)])).findings,
            [Finding::TaskScriptTooLarge]
        );
        let bytes = vec![0; PackageKind::ScheduledTask.max_bytes() + 1];
        assert!(super::inspect(&bytes, None, PackageKind::ScheduledTask).is_none());
    }
    #[test]
    fn collector_preview_exposes_root_categories_but_not_private_paths() {
        let pack = br#"{"id":"fixture","version":"1.0.0","protocol":1,"category":"local_collector","collector":{"id":"fixture","pathHint":"PRIVATE_HINT"},"entry":{"wasm32-unknown-unknown":"fixture.wasm"}}"#;
        let permissions = br#"{"abi":1,"requires":["collector.fs.v1"],"allowed_roots":[{"base":"env_or_home","env":"PRIVATE_ENV","rel":"PRIVATE_ROOT"}]}"#;
        let bytes = archive(&[
            ("pack.json", pack),
            ("wasm.json", permissions),
            ("fixture.wasm", &WASM_V1_HEADER),
        ]);
        let result = super::inspect(&bytes, None, PackageKind::LocalCollector).unwrap();
        assert!(matches!(result.layout, Layout::Recognized));
        let json = serde_json::to_value(result).unwrap();
        assert_eq!(
            json["localCollector"]["rootCategoryCounts"]["env_or_home"],
            1
        );
        assert!(!json.to_string().contains("PRIVATE_"));
        assert!(matches!(
            super::inspect(&bytes, Some([0; 32]), PackageKind::LocalCollector)
                .unwrap()
                .layout,
            Layout::NotChecked
        ));
        let mixed = archive(&[
            ("pack.json", pack),
            ("wasm.json", permissions),
            ("plugin.js", b"fixture"),
        ]);
        assert_eq!(
            super::inspect(&mixed, None, PackageKind::LocalCollector)
                .unwrap()
                .findings,
            [Finding::AmbiguousCollectorLayout]
        );
        let invalid = archive(&[
            ("pack.json", pack),
            (
                "wasm.json",
                br#"{"abi":1,"requires":["http.v1"],"allowed_roots":[{"base":"home"}]}"#,
            ),
        ]);
        assert_eq!(
            super::inspect(&invalid, None, PackageKind::LocalCollector)
                .unwrap()
                .findings,
            [Finding::UnsupportedCollectorCapability]
        );
    }

    #[test]
    fn claude_code_0_1_collector_shape_is_bounded_metadata_only() {
        // Pin the upstream manifest shape at 3f4b1076. All paths are synthetic
        // and the module is only the WASM header; no guest or local I/O.
        let pack = br#"{"id":"agent2api-collector-claude-code","version":"0.1.0","category":"local_collector","protocol":1,"collector":{"id":"claude-code","pathHint":"SYNTHETIC_HINT"},"entry":{"wasm32-unknown-unknown":"claude_code.wasm"}}"#;
        let permissions = br#"{"abi":1,"verified":true,"requires":["collector.fs.v1","clock.v1","runtime.platform.v1"],"allowed_roots":[{"base":"env_or_home","env":"SYNTHETIC_ROOT_ENV","fallbackRel":"SYNTHETIC_FALLBACK","rel":"","kind":"cli","label":"SYNTHETIC_LABEL","wsl":true},{"base":"home","rel":"SYNTHETIC_XDG","kind":"cli_xdg","wsl":true}],"memory_mib":128}"#;
        let input = |permissions: &[u8]| {
            archive(&[
                ("pack.json", pack),
                ("wasm.json", permissions),
                ("claude_code.wasm", &WASM_V1_HEADER),
            ])
        };
        let result =
            super::inspect(&input(permissions), None, PackageKind::LocalCollector).unwrap();
        assert!(matches!(result.layout, Layout::Recognized));
        let json = serde_json::to_value(result).unwrap();
        let collector = &json["localCollector"];
        assert_eq!(collector["id"], "agent2api-collector-claude-code");
        assert_eq!(collector["collectorId"], "claude-code");
        assert_eq!(collector["version"], "0.1.0");
        assert_eq!(
            collector["rootCategoryCounts"],
            serde_json::json!({"env_or_home":1,"home":1})
        );
        assert_eq!(
            collector["declaredCapabilities"],
            serde_json::json!(["collector.fs.v1", "clock.v1", "runtime.platform.v1"])
        );
        assert_eq!(collector["uninspectedPermissionFields"], 2);
        assert!(collector.get("verified").is_none());
        assert!(!json.to_string().contains("SYNTHETIC_"));
        let mut with_origin: serde_json::Value = serde_json::from_slice(permissions).unwrap();
        with_origin["origins"] = serde_json::json!(["https://invalid.example"]);
        let result = super::inspect(
            &input(&serde_json::to_vec(&with_origin).unwrap()),
            None,
            PackageKind::LocalCollector,
        )
        .unwrap();
        assert_eq!(result.findings, [Finding::UnsupportedCollectorCapability]);
        assert!(result.local_collector.is_none());
    }
}
