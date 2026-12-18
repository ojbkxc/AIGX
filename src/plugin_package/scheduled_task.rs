//! Read only the declared metadata from an Agent2API QuickJS task archive.
//! The JS body, icons, field defaults and signing material are never returned
//! or interpreted, and no task is registered.
use std::{
    collections::{BTreeMap, HashSet},
    io::Read,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{task_calendar, valid_id, valid_version, Archive, Finding};

pub(super) const MAX_SCRIPT_BYTES: u64 = 256 * 1024;
const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_TASK_MANIFEST_BYTES: u64 = 32 * 1024;
const SCRIPT_NAMES: [&str; 2] = ["script.js", "plugin.js"];
const HEADER_MARKER: &[u8] = b"@agent2api-task-plugin";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TaskPreview {
    pub(super) id: String,
    name: String,
    pub(super) version: String,
    default_cron: Option<String>,
    default_timezone: Option<String>,
    default_timeout: Option<i64>,
    permissions: PermissionDeclarations,
    field_count: usize,
    action_count: usize,
    status_field_count: usize,
    additional_fields: Vec<String>,
    manifest_supplied: bool,
    signature_declared: bool,
    registration_review: RegistrationReview,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RegistrationReview {
    scope: &'static str,
    required_field_count: usize,
    secret_field_count: usize,
    findings: Vec<ReviewFinding>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum ReviewFinding {
    InvalidDefaultCron,
    InvalidDefaultTimezone,
    InvalidDefaultTimeout,
    InvalidFieldIdentifier,
    DuplicateFieldIdentifier,
    UnsupportedFieldType,
    InvalidFieldFlags,
    UnknownFieldConditionReference,
    InvalidActionIdentifier,
    DuplicateActionIdentifier,
    UnknownInlineActionTarget,
    InvalidStatusIdentifier,
    DuplicateStatusIdentifier,
}

#[derive(Debug, Default, Deserialize, Serialize)]
struct PermissionDeclarations {
    #[serde(default)]
    domains: Vec<String>,
    #[serde(default)]
    notify: bool,
    #[serde(default)]
    captcha: bool,
    #[serde(skip_deserializing)]
    additional_fields: Vec<String>,
    #[serde(flatten, skip_serializing)]
    unknown: BTreeMap<String, Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    id: String,
    name: String,
    version: String,
    default_cron: Option<String>,
    default_timezone: Option<String>,
    default_timeout: Option<i64>,
    #[serde(default)]
    permissions: PermissionDeclarations,
    #[serde(default)]
    fields: Vec<Value>,
    #[serde(default)]
    actions: Vec<Value>,
    #[serde(default)]
    status_fields: Vec<Value>,
    #[serde(flatten)]
    additional: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
struct Pack {
    id: String,
    version: String,
    category: Option<String>,
    target: Option<String>,
    entry: Option<String>,
    signature: Option<Value>,
}

fn read_small_entry(archive: &mut Archive<'_>, name: &str, cap: u64) -> Result<Vec<u8>, Finding> {
    let mut entry = archive
        .by_name(name)
        .map_err(|_| Finding::InvalidTaskPack)?;
    if entry.is_dir() || entry.size() > cap {
        return Err(Finding::InvalidTaskPack);
    }
    let mut bytes = Vec::new();
    let declared = entry.size();
    entry
        .by_ref()
        .take(cap + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Finding::InvalidTaskPack)?;
    if bytes.len() as u64 != declared || bytes.len() as u64 > cap {
        return Err(Finding::InvalidTaskPack);
    }
    Ok(bytes)
}

pub(super) fn inspect(archive: &mut Archive<'_>) -> Result<TaskPreview, Finding> {
    let mut script = None;
    let mut manifest = false;
    for name in archive.file_names() {
        let normalized = name.trim_end_matches('/');
        let short = normalized.rsplit('/').next().unwrap_or_default();
        if short.eq_ignore_ascii_case("wasm.json") || short.to_ascii_lowercase().ends_with(".wasm")
        {
            return Err(Finding::AmbiguousTaskLayout);
        }
        if short.eq_ignore_ascii_case("pack.json") {
            if name != "pack.json" || manifest {
                return Err(Finding::AmbiguousTaskLayout);
            }
            manifest = true;
        }
        if SCRIPT_NAMES
            .iter()
            .any(|candidate| short.eq_ignore_ascii_case(candidate))
        {
            if !SCRIPT_NAMES.contains(&name) || script.is_some() {
                return Err(Finding::AmbiguousTaskLayout);
            }
            script = SCRIPT_NAMES
                .iter()
                .copied()
                .find(|candidate| *candidate == name);
        }
    }
    let script = script.ok_or(Finding::MissingTaskScript)?;
    let header = read_header(archive, script)?;
    validate_header(&header)?;
    let manifest_pack = if manifest {
        let bytes = read_small_entry(archive, "pack.json", MAX_TASK_MANIFEST_BYTES)?;
        let pack: Pack = serde_json::from_slice(&bytes).map_err(|_| Finding::InvalidTaskPack)?;
        if pack
            .category
            .as_deref()
            .is_some_and(|category| category != "scheduled_task")
            || pack
                .target
                .as_deref()
                .is_some_and(|target| target != "task-script")
            || pack.entry.as_deref().is_some_and(|entry| entry != script)
        {
            return Err(Finding::ConflictingTaskManifest);
        }
        if pack.id != header.id || pack.version != header.version {
            return Err(Finding::TaskIdentityMismatch);
        }
        Some(pack)
    } else {
        None
    };
    preview(header, manifest_pack)
}

pub(super) fn inspect_script(bytes: &[u8]) -> Result<TaskPreview, Finding> {
    if bytes.len() > MAX_SCRIPT_BYTES as usize {
        return Err(Finding::TaskScriptTooLarge);
    }
    // The input is a text file, but its body is never parsed as JavaScript.
    std::str::from_utf8(bytes).map_err(|_| Finding::InvalidTaskHeader)?;
    let header = parse_header(bytes)?;
    validate_header(&header)?;
    preview(header, None)
}

fn validate_header(header: &Header) -> Result<(), Finding> {
    if !valid_id(&header.id)
        || !header.id.as_bytes()[0].is_ascii_lowercase()
        || !valid_version(&header.version)
        || !bounded_label(&header.name, 256)
        || header
            .default_cron
            .as_deref()
            .is_some_and(|s| !bounded_label(s, 128))
        || header
            .default_timezone
            .as_deref()
            .is_some_and(|s| !bounded_label(s, 128))
        || header.default_timeout.is_some_and(|seconds| seconds <= 0)
        || header.permissions.domains.len() > 32
        || header
            .permissions
            .domains
            .iter()
            .any(|domain| !bounded_label(domain, 253))
        || !objects(&header.fields, 64)
        || !objects(&header.actions, 16)
        || !objects(&header.status_fields, 16)
    {
        return Err(Finding::InvalidTaskHeader);
    }
    Ok(())
}

fn declaration_id<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    let id = value.get(key)?.as_str()?.trim();
    let starts_valid = id
        .as_bytes()
        .first()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_');
    if !starts_valid
        || id.len() > 64
        || matches!(id, "__proto__" | "prototype" | "constructor" | "signal")
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return None;
    }
    Some(id)
}

fn identifiers<'a>(
    rows: &'a [Value],
    key: &str,
    findings: &mut Vec<ReviewFinding>,
    invalid: ReviewFinding,
    duplicate: ReviewFinding,
) -> HashSet<&'a str> {
    let mut identifiers = HashSet::with_capacity(rows.len());
    let mut invalid_found = false;
    let mut duplicate_found = false;
    for row in rows {
        match declaration_id(row, key) {
            Some(id) => duplicate_found |= !identifiers.insert(id),
            None => invalid_found = true,
        }
    }
    if invalid_found {
        findings.push(invalid);
    }
    if duplicate_found {
        findings.push(duplicate);
    }
    identifiers
}

fn review(header: &Header) -> RegistrationReview {
    use ReviewFinding::*;
    let mut findings = Vec::new();
    if header
        .default_cron
        .as_deref()
        .is_some_and(|cron| task_calendar::parse_cron(cron).is_err())
    {
        findings.push(InvalidDefaultCron);
    }
    if header
        .default_timezone
        .as_deref()
        .is_some_and(|zone| task_calendar::parse_timezone(zone).is_err())
    {
        findings.push(InvalidDefaultTimezone);
    }
    if header
        .default_timeout
        .is_some_and(|seconds| !(1..=300).contains(&seconds))
    {
        findings.push(InvalidDefaultTimeout);
    }
    let fields = identifiers(
        &header.fields,
        "key",
        &mut findings,
        InvalidFieldIdentifier,
        DuplicateFieldIdentifier,
    );
    identifiers(
        &header.actions,
        "id",
        &mut findings,
        InvalidActionIdentifier,
        DuplicateActionIdentifier,
    );
    identifiers(
        &header.status_fields,
        "key",
        &mut findings,
        InvalidStatusIdentifier,
        DuplicateStatusIdentifier,
    );
    if header.fields.iter().any(|field| {
        !matches!(
            field.get("type").and_then(Value::as_str),
            Some(
                "text"
                    | "password"
                    | "textarea"
                    | "number"
                    | "switch"
                    | "select"
                    | "segmented"
                    | "multiselect"
            )
        )
    }) {
        findings.push(UnsupportedFieldType);
    }
    if header.fields.iter().any(|field| {
        ["required", "secret"]
            .iter()
            .any(|key| field.get(*key).is_some_and(|value| !value.is_boolean()))
    }) {
        findings.push(InvalidFieldFlags);
    }
    if header.fields.iter().any(|field| {
        field.get("when").is_some_and(|condition| {
            !condition.is_null()
                && !condition
                    .get("key")
                    .and_then(Value::as_str)
                    .is_some_and(|key| fields.contains(key))
        })
    }) {
        findings.push(UnknownFieldConditionReference);
    }
    if header.actions.iter().any(|action| {
        action.get("placement").and_then(Value::as_str) == Some("inline")
            && !action
                .get("attachToField")
                .and_then(Value::as_str)
                .is_some_and(|key| fields.contains(key))
    }) {
        findings.push(UnknownInlineActionTarget);
    }
    RegistrationReview {
        scope: "declared_identifiers_fields_and_schedule_defaults_only",
        required_field_count: header
            .fields
            .iter()
            .filter(|field| field.get("required").and_then(Value::as_bool) == Some(true))
            .count(),
        secret_field_count: header
            .fields
            .iter()
            .filter(|field| {
                field.get("secret").and_then(Value::as_bool) == Some(true)
                    || field.get("type").and_then(Value::as_str) == Some("password")
            })
            .count(),
        findings,
    }
}

fn preview(mut header: Header, manifest_pack: Option<Pack>) -> Result<TaskPreview, Finding> {
    header.permissions.additional_fields = unhandled_keys(&header.permissions.unknown)?;
    header.permissions.unknown.clear();
    let registration_review = review(&header);
    Ok(TaskPreview {
        additional_fields: unhandled_keys(&header.additional)?,
        id: header.id,
        name: header.name,
        version: header.version,
        default_cron: header.default_cron,
        default_timezone: header.default_timezone,
        default_timeout: header.default_timeout,
        permissions: header.permissions,
        field_count: header.fields.len(),
        action_count: header.actions.len(),
        status_field_count: header.status_fields.len(),
        manifest_supplied: manifest_pack.is_some(),
        signature_declared: manifest_pack.is_some_and(|pack| pack.signature.is_some()),
        registration_review,
    })
}

fn bounded_label(s: &str, bytes: usize) -> bool {
    !s.trim().is_empty() && s.len() <= bytes && !s.chars().any(char::is_control)
}

fn objects(values: &[Value], max: usize) -> bool {
    values.len() <= max && values.iter().all(Value::is_object)
}

fn unhandled_keys(values: &BTreeMap<String, Value>) -> Result<Vec<String>, Finding> {
    if values.len() > 32 || values.keys().any(|key| !bounded_label(key, 96)) {
        return Err(Finding::InvalidTaskHeader);
    }
    Ok(values.keys().cloned().collect())
}

fn trim_ascii_start(mut bytes: &[u8]) -> &[u8] {
    while bytes.first().is_some_and(u8::is_ascii_whitespace) {
        bytes = &bytes[1..];
    }
    bytes
}

fn read_header(archive: &mut Archive<'_>, script: &str) -> Result<Header, Finding> {
    let entry = archive
        .by_name(script)
        .map_err(|_| Finding::MissingTaskScript)?;
    if entry.is_dir() || entry.size() > MAX_SCRIPT_BYTES {
        return Err(Finding::TaskScriptTooLarge);
    }
    // Only decode the leading declaration. Bytes in the script body may be
    // truncated mid-codepoint and are deliberately not parsed or interpreted.
    let mut bytes = Vec::new();
    entry
        .take(MAX_HEADER_BYTES as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| Finding::InvalidTaskHeader)?;
    parse_header(&bytes)
}

fn parse_header(bytes: &[u8]) -> Result<Header, Finding> {
    let bytes = &bytes[..bytes.len().min(MAX_HEADER_BYTES)];
    let start = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let block = trim_ascii_start(start)
        .strip_prefix(b"/*")
        .ok_or(Finding::InvalidTaskHeader)?;
    let rest = trim_ascii_start(block)
        .strip_prefix(HEADER_MARKER)
        .ok_or(Finding::InvalidTaskHeader)?;
    if !rest.first().is_some_and(u8::is_ascii_whitespace) {
        return Err(Finding::InvalidTaskHeader);
    }
    let end = rest
        .windows(2)
        .position(|bytes| bytes == b"*/")
        .ok_or(Finding::InvalidTaskHeader)?;
    serde_json::from_slice(&rest[..end]).map_err(|_| Finding::InvalidTaskHeader)
}

#[cfg(all(test, target_os = "linux"))]
mod hosted_inert_quickjs {
    use super::inspect_script;
    use anyhow::{ensure, Result};
    use sha2::{Digest, Sha256};
    use std::time::{Duration, Instant};

    const SCRIPT: &[u8] = b"/* @agent2api-task-plugin\n{\"id\":\"test-task\",\"name\":\"Inert task\",\"version\":\"1.0.0\"}\n*/\n6 * 7";
    const SPIN: &[u8] = b"/* @agent2api-task-plugin\n{\"id\":\"test-task\",\"name\":\"Inert task\",\"version\":\"1.0.0\"}\n*/\nwhile (true) {}";

    fn evaluate(input: &[u8], approval: Option<[u8; 32]>) -> Result<i32> {
        ensure!(input == SCRIPT || input == SPIN, "not an embedded fixture");
        let preview = inspect_script(input).map_err(|_| anyhow::anyhow!("bad fixture"))?;
        ensure!(preview.id == "test-task" && preview.version == "1.0.0");
        ensure!(preview.registration_review.findings.is_empty());
        ensure!(preview.permissions.domains.is_empty());
        ensure!(!preview.permissions.notify && !preview.permissions.captcha);
        ensure!(preview.permissions.additional_fields.is_empty());
        ensure!(approval == Some(Sha256::digest(input).into()));

        let runtime = rquickjs::Runtime::new()?;
        runtime.set_memory_limit(4 * 1024 * 1024);
        runtime.set_max_stack_size(128 * 1024);
        let deadline = Instant::now() + Duration::from_secs(1);
        runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
        let context = rquickjs::Context::full(&runtime)?;
        context.with(|ctx| -> Result<i32> {
            ensure!(ctx.eval::<bool, _>(
                "typeof fetch === 'undefined' && typeof require === 'undefined' \
                 && typeof process === 'undefined' && typeof std === 'undefined' && typeof os === 'undefined'"
            )?);
            Ok(ctx.eval::<i32, _>(input)?)
        })
    }

    #[test]
    #[ignore = "fixed hosted OCI fixture; not a task runtime"]
    fn authorized_inert_task() -> Result<()> {
        let approval = Some(Sha256::digest(SCRIPT).into());
        assert!(evaluate(SCRIPT, None).is_err());
        assert!(evaluate(SCRIPT, Some([0; 32])).is_err());
        assert!(evaluate(b"6 * 7", approval).is_err());
        assert_eq!(evaluate(SCRIPT, approval)?, 42);
        let started = Instant::now();
        assert!(evaluate(SPIN, Some(Sha256::digest(SPIN).into())).is_err());
        assert!(started.elapsed() >= Duration::from_secs(1));
        println!("synthetic-quickjs-preview-bound-no-host-verified");
        Ok(())
    }
}
