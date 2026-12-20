//! Read-only local usage collector host: zero network, four declared read-only
//! capabilities, symlink-safe root guard and optional read-only SQLite queries.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{json, Value};

use super::host::{HostBridge, HostCallRequest, HostFailure};
use super::policy::{PermissionPolicy, RootEnvironment};

pub const MAX_READ_FILE_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_DIR_ENTRIES: usize = 50_000;
pub const MAX_DIR_DEPTH: usize = 12;
pub const MAX_SQLITE_ROWS: usize = 50_000;
const MAX_SQL_BYTES: usize = 8 * 1024;

/// Prefix-checked, symlink-safe whitelist of read-only roots.
#[derive(Clone, Debug, Default)]
pub struct PathGuard {
    roots: Vec<PathBuf>,
}

impl PathGuard {
    /// Canonicalize existing absolute roots; relative paths and `..` are rejected.
    pub fn new<I>(roots: I) -> Result<Self, String>
    where
        I: IntoIterator<Item = PathBuf>,
    {
        let mut sanitized = Vec::new();
        for root in roots {
            if !root.is_absolute() {
                return Err("collector allowed root must be absolute".into());
            }
            if root
                .components()
                .any(|part| matches!(part, Component::ParentDir))
            {
                return Err("collector allowed root must not contain ..".into());
            }
            match std::fs::canonicalize(&root) {
                Ok(canonical) => {
                    if canonical.is_dir() && !sanitized.contains(&canonical) {
                        sanitized.push(canonical);
                    }
                }
                Err(_) => {
                    // Missing roots grant nothing until they exist.
                }
            }
        }
        Ok(Self { roots: sanitized })
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    pub fn is_empty(&self) -> bool {
        self.roots.is_empty()
    }

    /// Resolve a plugin-provided path to a real path strictly inside a root.
    pub fn check_allowed(&self, raw: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_control) {
            return Err("collector path is invalid".into());
        }
        if self.roots.is_empty() {
            return Err("collector has no authorized local read-only roots".into());
        }
        let target = Path::new(trimmed);
        if !target.is_absolute() {
            return Err("collector path must be absolute".into());
        }
        let resolved = resolve_canonical_target(target)?;
        if self.roots.iter().any(|root| resolved.starts_with(root)) {
            Ok(resolved)
        } else {
            Err("collector path is outside authorized read-only roots".into())
        }
    }
}

fn resolve_canonical_target(target: &Path) -> Result<PathBuf, String> {
    if target
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("collector path must not contain ..".into());
    }
    if std::fs::symlink_metadata(target).is_ok() {
        return std::fs::canonicalize(target)
            .map_err(|_| "collector path cannot be canonicalized".to_string());
    }
    // Walk up to the nearest existing ancestor and canonicalize it, then append
    // the missing suffix. This blocks symlinked parents escaping the root.
    let mut suffix = Vec::new();
    let mut cursor = target.to_path_buf();
    loop {
        let Some(name) = cursor.file_name().map(|n| n.to_os_string()) else {
            return Err("collector path has no existing ancestor".into());
        };
        suffix.push(name);
        if !cursor.pop() {
            return Err("collector path has no existing ancestor".into());
        }
        if std::fs::symlink_metadata(&cursor).is_ok() {
            let mut resolved = std::fs::canonicalize(&cursor)
                .map_err(|_| "collector path ancestor cannot be canonicalized".to_string())?;
            for part in suffix.iter().rev() {
                resolved.push(part);
            }
            return Ok(resolved);
        }
        if suffix.len() > 256 {
            return Err("collector path is too deep".into());
        }
    }
}

/// Collector host bridge. All filesystem/SQLite work runs in blocking tasks
/// and is re-checked against [`PathGuard`] on every call.
pub struct CollectorHost {
    policy: Arc<PermissionPolicy>,
    guard: PathGuard,
}

impl CollectorHost {
    pub fn new(
        policy: Arc<PermissionPolicy>,
        env: &RootEnvironment,
        extra_roots: &[PathBuf],
    ) -> Result<Self, String> {
        let roots = policy.resolve_roots(env, extra_roots);
        let guard = PathGuard::new(roots)?;
        Ok(Self { policy, guard })
    }

    pub fn new_with_guard(policy: Arc<PermissionPolicy>, guard: PathGuard) -> Self {
        Self { policy, guard }
    }

    pub fn guard(&self) -> &PathGuard {
        &self.guard
    }

    fn require(&self, capability: &str) -> Result<(), HostFailure> {
        if self.policy.allows_capability(capability) {
            Ok(())
        } else {
            Err(HostFailure::forbidden(format!(
                "collector did not declare {capability}"
            )))
        }
    }
}

#[async_trait]
impl HostBridge for CollectorHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        match request.method.as_str() {
            "clock.now" => {
                self.require("clock.v1")?;
                Ok(json!(crate::clock::now_ms()))
            }
            "runtime.platform" => {
                self.require("runtime.platform.v1")?;
                Ok(json!(match std::env::consts::OS {
                    "windows" => "win",
                    "macos" => "mac",
                    "linux" => "linux",
                    _ => "other",
                }))
            }
            "fs.stat" | "fs.list_dir" | "fs.read_file" => {
                self.require("collector.fs.v1")?;
                let guard = self.guard.clone();
                let method = request.method.clone();
                let params = request.params.clone();
                tokio::task::spawn_blocking(move || dispatch_fs(&guard, &method, &params))
                    .await
                    .map_err(|_| HostFailure::failed("collector filesystem task failed"))?
            }
            "sqlite.query" => {
                self.require("collector.sqlite.v1")?;
                let guard = self.guard.clone();
                let params = request.params.clone();
                tokio::task::spawn_blocking(move || dispatch_sqlite(&guard, &params))
                    .await
                    .map_err(|_| HostFailure::failed("collector sqlite task failed"))?
            }
            other => Err(HostFailure::forbidden(format!(
                "collector host does not implement method {other}"
            ))),
        }
    }
}

fn dispatch_fs(guard: &PathGuard, method: &str, params: &Value) -> Result<Value, HostFailure> {
    match method {
        "fs.stat" => fs_stat(guard, params),
        "fs.list_dir" => fs_list_dir(guard, params),
        "fs.read_file" => fs_read_file(guard, params),
        _ => Err(HostFailure::bad_params("unknown fs method")),
    }
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn fs_stat(guard: &PathGuard, params: &Value) -> Result<Value, HostFailure> {
    let raw = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("fs.stat missing path"))?;
    let path = guard.check_allowed(raw).map_err(HostFailure::forbidden)?;
    let meta = match std::fs::metadata(&path) {
        Ok(meta) => meta,
        Err(_) => return Ok(json!({ "exists": false })),
    };
    let mtime = mtime_ms(&meta);
    let size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
    // Incremental collectors use the fingerprint, not the main file's stat.
    // An uncheckpointed SQLite commit changes only a same-directory WAL.
    let mut fingerprint = (mtime, size);
    if meta.is_file() {
        // Append to the actual OS name (do not change the extension). The base
        // was resolved inside a guarded directory. Never follow a sidecar link.
        let mut wal = path.into_os_string();
        wal.push("-wal");
        let sidecar = std::fs::symlink_metadata(Path::new(&wal)).ok();
        if let Some(wal_meta) = sidecar.filter(|m| m.is_file()) {
            fingerprint.0 = fingerprint.0.max(mtime_ms(&wal_meta));
            let wal_size = i64::try_from(wal_meta.len()).unwrap_or(i64::MAX);
            fingerprint.1 = fingerprint.1.saturating_add(wal_size);
        }
    }
    Ok(json!({
        "exists": true,
        "isFile": meta.is_file(),
        "isDir": meta.is_dir(),
        "mtimeMs": mtime,
        "sizeBytes": size,
        "fingerprintMtimeMs": fingerprint.0,
        "fingerprintSizeBytes": fingerprint.1,
    }))
}

fn fs_list_dir(guard: &PathGuard, params: &Value) -> Result<Value, HostFailure> {
    let raw = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("fs.list_dir missing path"))?;
    let root = guard.check_allowed(raw).map_err(HostFailure::forbidden)?;
    if !root.is_dir() {
        return Ok(json!({ "entries": [] }));
    }
    let recursive = params
        .get("recursive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let max_depth = params
        .get("maxDepth")
        .and_then(Value::as_u64)
        .unwrap_or(if recursive { MAX_DIR_DEPTH as u64 } else { 1 })
        .clamp(1, MAX_DIR_DEPTH as u64) as usize;
    let extension = params
        .get("extension")
        .and_then(Value::as_str)
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let mut entries = Vec::new();
    let mut stack = vec![(root, 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            if entries.len() >= MAX_DIR_ENTRIES {
                break;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                if recursive && depth + 1 < max_depth {
                    stack.push((path.clone(), depth + 1));
                }
                if extension.is_some() {
                    continue;
                }
            } else if file_type.is_file() {
                if let Some(ext) = &extension {
                    let matched = path
                        .extension()
                        .and_then(|value| value.to_str())
                        .is_some_and(|value| value.eq_ignore_ascii_case(ext));
                    if !matched {
                        continue;
                    }
                }
            } else {
                continue;
            }
            let meta = entry.metadata().ok();
            entries.push(json!({
                "name": entry.file_name().to_string_lossy().to_string(),
                "path": path.to_string_lossy().to_string(),
                "isFile": file_type.is_file(),
                "isDir": file_type.is_dir(),
                "mtimeMs": meta.as_ref().map(mtime_ms).unwrap_or(0),
                "sizeBytes": meta.as_ref().map(|m| m.len() as i64).unwrap_or(0),
            }));
        }
        if entries.len() >= MAX_DIR_ENTRIES {
            break;
        }
    }
    Ok(json!({ "entries": entries }))
}

fn fs_read_file(guard: &PathGuard, params: &Value) -> Result<Value, HostFailure> {
    let raw = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("fs.read_file missing path"))?;
    let path = guard.check_allowed(raw).map_err(HostFailure::forbidden)?;
    let meta = std::fs::metadata(&path)
        .map_err(|_| HostFailure::not_found("collector file does not exist"))?;
    if !meta.is_file() {
        return Err(HostFailure::not_found(
            "collector target is not a regular file",
        ));
    }
    let file_size = meta.len();
    let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let max_bytes = params
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(16 * 1024 * 1024)
        .clamp(1, MAX_READ_FILE_BYTES);
    let encoding = params
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("utf8");
    if offset == 0
        && file_size > max_bytes
        && params.get("allowTruncate").and_then(Value::as_bool) != Some(true)
    {
        return Err(HostFailure::too_large(format!(
            "file size ({file_size}) exceeds single read limit ({max_bytes})"
        )));
    }
    let mut file = File::open(&path)
        .map_err(|_| HostFailure::failed("failed to open collector file read-only"))?;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .map_err(|_| HostFailure::failed("failed to seek collector file"))?;
    }
    let mut buffer = Vec::new();
    file.take(max_bytes)
        .read_to_end(&mut buffer)
        .map_err(|_| HostFailure::failed("failed to read collector file"))?;
    let truncated = offset.saturating_add(buffer.len() as u64) < file_size;
    if encoding == "base64" {
        Ok(json!({
            "bytesBase64": base64::engine::general_purpose::STANDARD.encode(&buffer),
            "sizeBytes": file_size as i64,
            "truncated": truncated,
        }))
    } else {
        Ok(json!({
            "text": String::from_utf8_lossy(&buffer).into_owned(),
            "sizeBytes": file_size as i64,
            "truncated": truncated,
        }))
    }
}

fn validate_readonly_select(sql: &str) -> Result<String, HostFailure> {
    let trimmed = sql.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SQL_BYTES {
        return Err(HostFailure::bad_params("SQL is empty or too long"));
    }
    if trimmed.contains(';') || trimmed.contains("--") || trimmed.contains("/*") {
        return Err(HostFailure::forbidden(
            "read-only SQL forbids multiple statements and comments",
        ));
    }
    let upper = trimmed.to_ascii_uppercase();
    if !(upper.starts_with("SELECT ") || upper.starts_with("WITH ")) {
        return Err(HostFailure::forbidden(
            "only SELECT/WITH queries are allowed",
        ));
    }
    for keyword in [
        "INSERT",
        "UPDATE",
        "DELETE",
        "DROP",
        "ALTER",
        "CREATE",
        "REPLACE",
        "VACUUM",
        "ATTACH",
        "DETACH",
        "PRAGMA",
        "REINDEX",
        "LOAD_EXTENSION",
    ] {
        if upper
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|word| word == keyword)
        {
            return Err(HostFailure::forbidden(format!(
                "read-only SQL forbids keyword {keyword}"
            )));
        }
    }
    Ok(trimmed.to_string())
}

fn dispatch_sqlite(guard: &PathGuard, params: &Value) -> Result<Value, HostFailure> {
    let raw = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("sqlite.query missing path"))?;
    let path = guard.check_allowed(raw).map_err(HostFailure::forbidden)?;
    let sql = params
        .get("sql")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("sqlite.query missing sql"))?;
    let sql = validate_readonly_select(sql)?;
    let bound = params
        .get("params")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if bound.len() > 64 {
        return Err(HostFailure::bad_params("too many SQL parameters"));
    }
    if !path.is_file() {
        return Err(HostFailure::not_found(
            "sqlite database file does not exist",
        ));
    }
    let max_rows = params
        .get("maxRows")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, MAX_SQLITE_ROWS as u64) as usize)
        .unwrap_or(MAX_SQLITE_ROWS);
    #[cfg(feature = "sqlite-kv")]
    {
        sqlite_query_impl(&path, &sql, &bound, max_rows)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (&path, &sql, &bound, max_rows);
        Err(HostFailure::unimplemented(
            "sqlite collector capability requires sqlite-kv feature",
        ))
    }
}

#[cfg(feature = "sqlite-kv")]
fn sqlite_query_impl(
    path: &Path,
    sql: &str,
    bound: &[Value],
    max_rows: usize,
) -> Result<Value, HostFailure> {
    use rusqlite::types::Value as SqlValue;
    use rusqlite::{params_from_iter, Connection, OpenFlags};

    fn to_sql(value: &Value) -> Result<SqlValue, HostFailure> {
        match value {
            Value::Null => Ok(SqlValue::Null),
            Value::Bool(value) => Ok(SqlValue::Integer(i64::from(*value))),
            Value::Number(number) => {
                if let Some(int) = number.as_i64() {
                    Ok(SqlValue::Integer(int))
                } else if let Some(float) = number.as_f64() {
                    Ok(SqlValue::Real(float))
                } else {
                    Err(HostFailure::bad_params("unsupported SQL number"))
                }
            }
            Value::String(text) => Ok(SqlValue::Text(text.clone())),
            _ => Err(HostFailure::bad_params("SQL parameters allow scalars only")),
        }
    }

    fn cell_to_json(value: rusqlite::types::ValueRef<'_>) -> Value {
        use rusqlite::types::ValueRef;
        match value {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(int) => json!(int),
            ValueRef::Real(float) => json!(float),
            ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
            ValueRef::Blob(bytes) => json!({
                "__bytes_b64": base64::engine::general_purpose::STANDARD.encode(bytes)
            }),
        }
    }

    fn run_on(
        conn: &Connection,
        sql: &str,
        bound: &[SqlValue],
        max_rows: usize,
    ) -> Result<Value, rusqlite::Error> {
        let mut statement = conn.prepare(sql)?;
        let columns: Vec<String> = (0..statement.column_count())
            .map(|index| statement.column_name(index).unwrap_or("").to_string())
            .collect();
        let mut rows_out = Vec::new();
        let mut rows = statement.query(params_from_iter(bound.iter().cloned()))?;
        while let Some(row) = rows.next()? {
            if rows_out.len() >= max_rows {
                break;
            }
            let mut cells = Vec::with_capacity(columns.len());
            for index in 0..columns.len() {
                cells.push(cell_to_json(row.get_ref(index)?));
            }
            rows_out.push(Value::Array(cells));
        }
        Ok(json!({ "columns": columns, "rows": rows_out }))
    }

    fn configure(conn: &Connection) {
        let _ = conn.busy_timeout(std::time::Duration::from_millis(800));
        let _ = conn.execute_batch("PRAGMA query_only = ON;");
    }

    let sql_bound: Vec<SqlValue> = bound.iter().map(to_sql).collect::<Result<Vec<_>, _>>()?;
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if let Ok(conn) = Connection::open_with_flags(path, flags) {
        configure(&conn);
        if let Ok(result) = run_on(&conn, sql, &sql_bound, max_rows) {
            return Ok(result);
        }
    }
    // Fallback: copy the DB (and WAL/SHM siblings) to an isolated temp file so
    // the remote plugin never writes to the user's database.
    use std::sync::atomic::{AtomicU64, Ordering};
    static SNAPSHOT_ID: AtomicU64 = AtomicU64::new(1);
    let snapshot_dir = std::env::temp_dir().join(format!(
        "aigx-collector-{}-{}",
        std::process::id(),
        SNAPSHOT_ID.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&snapshot_dir)
        .map_err(|_| HostFailure::failed("failed to create sqlite snapshot directory"))?;
    let result = (|| -> Result<Value, HostFailure> {
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| HostFailure::failed("invalid sqlite file name"))?;
        let copy_path = snapshot_dir.join(file_name);
        std::fs::copy(path, &copy_path)
            .map_err(|_| HostFailure::failed("failed to copy sqlite snapshot"))?;
        for suffix in ["-wal", "-shm"] {
            let source = PathBuf::from(format!("{}{suffix}", path.to_string_lossy()));
            if source.is_file() {
                let _ = std::fs::copy(&source, snapshot_dir.join(format!("{file_name}{suffix}")));
            }
        }
        let conn = Connection::open_with_flags(&copy_path, flags)
            .map_err(|_| HostFailure::failed("failed to open sqlite snapshot read-only"))?;
        configure(&conn);
        run_on(&conn, sql, &sql_bound, max_rows)
            .map_err(|error| HostFailure::new("sqlite", error.to_string()))
    })();
    let _ = std::fs::remove_dir_all(&snapshot_dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::policy::PermissionPolicy;
    use crate::plugin_runtime::PluginFamily;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let path = std::env::temp_dir().join(format!(
            "aigx-collector-test-{}-{}-{}",
            std::process::id(),
            tag,
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn collector_policy() -> Arc<PermissionPolicy> {
        Arc::new(
            PermissionPolicy::collector_from_manifests(
                &json!({
                    "id": "demo-collector",
                    "version": "0.1.0",
                    "category": "local_collector",
                    "protocol": 1,
                    "collector": {"id": "demo"}
                }),
                &json!({
                    "abi": 1,
                    "requires": ["collector.fs.v1", "clock.v1", "runtime.platform.v1"],
                    "allowed_roots": [{"base": "home", "rel": ".demo", "kind": "cli", "label": "Demo CLI"}]
                }),
            )
            .unwrap(),
        )
    }

    #[test]
    fn path_guard_rejects_escape_prefix_and_symlinks() {
        let base = temp_dir("guard");
        let root = base.join("root");
        let sibling = base.join("sibling");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(root.join("ok.txt"), b"ok").unwrap();
        std::fs::write(sibling.join("secret.txt"), b"secret").unwrap();
        let guard = PathGuard::new(vec![root.clone()]).unwrap();
        assert!(guard
            .check_allowed(root.join("ok.txt").to_str().unwrap())
            .is_ok());
        assert!(guard
            .check_allowed(sibling.join("secret.txt").to_str().unwrap())
            .is_err());
        assert!(guard
            .check_allowed(
                root.join("..")
                    .join("sibling")
                    .join("secret.txt")
                    .to_str()
                    .unwrap()
            )
            .is_err());
        assert!(guard.check_allowed("relative/path").is_err());
        assert!(guard.check_allowed("").is_err());
        // A sibling whose name shares the root string prefix must not pass.
        let prefix_sibling = base.join("root2");
        std::fs::create_dir_all(&prefix_sibling).unwrap();
        std::fs::write(prefix_sibling.join("x"), b"x").unwrap();
        assert!(guard
            .check_allowed(prefix_sibling.join("x").to_str().unwrap())
            .is_err());
        #[cfg(unix)]
        {
            let link = root.join("escape");
            std::os::unix::fs::symlink(&sibling, &link).unwrap();
            assert!(guard
                .check_allowed(link.join("secret.txt").to_str().unwrap())
                .is_err());
            let inner_link = root.join("inside");
            std::os::unix::fs::symlink(root.join("ok.txt"), &inner_link).unwrap();
            assert!(guard.check_allowed(inner_link.to_str().unwrap()).is_ok());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn collector_host_enforces_capabilities_and_read_limits() {
        let base = temp_dir("host");
        let root = base.join("root");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("file.txt"), b"hello").unwrap();
        std::fs::write(root.join("sub").join("nested.jsonl"), b"{}\n").unwrap();
        let guard = PathGuard::new(vec![root.clone()]).unwrap();
        let host = CollectorHost::new_with_guard(collector_policy(), guard);

        let clock = host
            .call(HostCallRequest::new("clock.now", json!({})))
            .await
            .unwrap();
        assert!(clock.as_i64().unwrap() > 0);
        let platform = host
            .call(HostCallRequest::new("runtime.platform", json!({})))
            .await
            .unwrap();
        assert!(platform.is_string());
        let stat = host
            .call(HostCallRequest::new(
                "fs.stat",
                json!({"path": root.join("file.txt")}),
            ))
            .await
            .unwrap();
        assert_eq!(stat["exists"], json!(true));
        assert_eq!(stat["isFile"], json!(true));
        let missing = host
            .call(HostCallRequest::new(
                "fs.stat",
                json!({"path": root.join("absent.txt")}),
            ))
            .await
            .unwrap();
        assert_eq!(missing["exists"], json!(false));
        let listed = host
            .call(HostCallRequest::new(
                "fs.list_dir",
                json!({"path": root, "recursive": true, "extension": "jsonl"}),
            ))
            .await
            .unwrap();
        let entries = listed["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"], json!("nested.jsonl"));
        let read = host
            .call(HostCallRequest::new(
                "fs.read_file",
                json!({"path": root.join("file.txt"), "maxBytes": 32}),
            ))
            .await
            .unwrap();
        assert_eq!(read["text"], json!("hello"));
        assert_eq!(read["truncated"], json!(false));
        let too_large = host
            .call(HostCallRequest::new(
                "fs.read_file",
                json!({"path": root.join("file.txt"), "maxBytes": 2}),
            ))
            .await
            .unwrap_err();
        assert_eq!(too_large.code, "too_large");
        // Network, credentials and writes are not part of the collector host.
        for method in ["http.open", "fs.write_file", "account.get"] {
            let failure = host
                .call(HostCallRequest::new(method, json!({})))
                .await
                .unwrap_err();
            assert_eq!(failure.code, "forbidden");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(feature = "sqlite-kv")]
    #[tokio::test]
    async fn stat_fingerprint_tracks_uncheckpointed_sqlite_commits() {
        let root = temp_dir("wal-stat");
        let path = root.join("usage.db");
        let writer = rusqlite::Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
                 CREATE TABLE usage (n INTEGER); PRAGMA wal_checkpoint(TRUNCATE);",
            )
            .unwrap();
        let guard = PathGuard::new(vec![root.clone()]).unwrap();
        let host = CollectorHost::new_with_guard(collector_policy(), guard);
        let stat = || HostCallRequest::new("fs.stat", json!({"path": path}));
        let before = host.call(stat()).await.unwrap();
        writer.execute("INSERT INTO usage VALUES (1)", []).unwrap();
        let after = host.call(stat()).await.unwrap();
        let wal = std::fs::metadata(root.join("usage.db-wal")).unwrap();
        assert!(wal.len() > 0);
        assert_eq!(before["sizeBytes"], after["sizeBytes"]);
        assert_eq!(before["mtimeMs"], after["mtimeMs"]);
        assert!(
            after["fingerprintSizeBytes"].as_i64().unwrap()
                > before["fingerprintSizeBytes"].as_i64().unwrap()
        );
        assert_eq!(
            after["fingerprintSizeBytes"],
            after["sizeBytes"].as_i64().unwrap() + wal.len() as i64
        );
        assert_eq!(
            after["fingerprintMtimeMs"],
            after["mtimeMs"].as_i64().unwrap().max(mtime_ms(&wal))
        );
        drop(writer);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stat_fingerprint_ignores_non_regular_sidecars() {
        let base = temp_dir("wal-type");
        let root = base.join("sandbox");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("usage");
        std::fs::write(&file, b"test").unwrap();
        let sidecar = root.join("usage-wal");
        let external = base.join("external");
        std::fs::write(&external, b"not included").unwrap();
        let guard = PathGuard::new(vec![root]).unwrap();
        let host = CollectorHost::new_with_guard(collector_policy(), guard);
        let stat = || HostCallRequest::new("fs.stat", json!({"path": file}));
        let original = host.call(stat()).await.unwrap();
        assert_eq!(original["fingerprintSizeBytes"], 4);
        std::os::unix::fs::symlink(external, &sidecar).unwrap();
        assert_eq!(original, host.call(stat()).await.unwrap());
        std::fs::remove_file(&sidecar).unwrap();
        std::fs::create_dir(sidecar).unwrap();
        assert_eq!(original, host.call(stat()).await.unwrap());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn sqlite_validation_only_allows_readonly_select() {
        assert!(validate_readonly_select("SELECT 1").is_ok());
        assert!(validate_readonly_select("WITH x AS (SELECT 1) SELECT * FROM x").is_ok());
        for bad in [
            "",
            "SELECT 1; SELECT 2",
            "SELECT 1 -- comment",
            "SELECT 1 /* c */",
            "INSERT INTO t VALUES (1)",
            "DELETE FROM t",
            "PRAGMA table_info(t)",
            "ATTACH DATABASE 'x' AS y",
            "SELECT * FROM t; DROP TABLE t",
        ] {
            assert!(
                validate_readonly_select(bad).is_err(),
                "should reject {bad}"
            );
        }
    }

    #[cfg(feature = "sqlite-kv")]
    #[tokio::test]
    async fn collector_sqlite_reads_only_within_guard() {
        let base = temp_dir("sqlite");
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let db_path = root.join("demo.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, data BLOB);
                 INSERT INTO items (name, data) VALUES ('alpha', X'0001');
                 INSERT INTO items (name, data) VALUES ('beta', NULL);",
            )
            .unwrap();
        }
        let guard = PathGuard::new(vec![root.clone()]).unwrap();
        let policy = Arc::new(
            PermissionPolicy::collector_from_manifests(
                &json!({
                    "id": "demo-collector",
                    "version": "0.1.0",
                    "category": "local_collector",
                    "protocol": 1,
                    "collector": {"id": "demo"}
                }),
                &json!({
                    "abi": 1,
                    "requires": ["collector.sqlite.v1"],
                    "allowed_roots": [{"base": "home", "rel": ".demo", "kind": "cli", "label": "Demo CLI"}]
                }),
            )
            .unwrap(),
        );
        let host = CollectorHost::new_with_guard(policy, guard);
        let result = host
            .call(HostCallRequest::new(
                "sqlite.query",
                json!({"path": db_path, "sql": "SELECT id, name, data FROM items ORDER BY id", "params": []}),
            ))
            .await
            .unwrap();
        assert_eq!(result["columns"], json!(["id", "name", "data"]));
        assert_eq!(result["rows"][0][1], json!("alpha"));
        assert!(result["rows"][0][2].get("__bytes_b64").is_some());
        let write = host
            .call(HostCallRequest::new(
                "sqlite.query",
                json!({"path": db_path, "sql": "DELETE FROM items", "params": []}),
            ))
            .await
            .unwrap_err();
        assert_eq!(write.code, "forbidden");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(feature = "sqlite-kv")]
    #[tokio::test]
    async fn collector_sqlite_respects_max_rows_and_missing_files() {
        let base = temp_dir("sqlite-max-rows");
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let db_path = root.join("rows.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE items (id INTEGER PRIMARY KEY);
                 INSERT INTO items (id) VALUES (1),(2),(3),(4),(5);",
            )
            .unwrap();
        }
        let guard = PathGuard::new(vec![root.clone()]).unwrap();
        let policy = Arc::new(
            PermissionPolicy::collector_from_manifests(
                &json!({
                    "id": "demo-collector",
                    "version": "0.1.0",
                    "category": "local_collector",
                    "protocol": 1,
                    "collector": {"id": "demo"}
                }),
                &json!({
                    "abi": 1,
                    "requires": ["collector.sqlite.v1"],
                    "allowed_roots": [{"base": "home", "rel": ".demo", "kind": "cli", "label": "Demo CLI"}]
                }),
            )
            .unwrap(),
        );
        let host = CollectorHost::new_with_guard(policy, guard);
        let limited = host
            .call(HostCallRequest::new(
                "sqlite.query",
                json!({
                    "path": db_path,
                    "sql": "SELECT id FROM items ORDER BY id",
                    "params": [],
                    "maxRows": 2
                }),
            ))
            .await
            .unwrap();
        assert_eq!(limited["rows"].as_array().unwrap().len(), 2);
        // maxRows 0 clamps to 1 (upstream clamp(1, 50000)).
        let clamped = host
            .call(HostCallRequest::new(
                "sqlite.query",
                json!({
                    "path": db_path,
                    "sql": "SELECT id FROM items ORDER BY id",
                    "params": [],
                    "maxRows": 0
                }),
            ))
            .await
            .unwrap();
        assert_eq!(clamped["rows"].as_array().unwrap().len(), 1);
        // Missing database file is reported as not_found before querying.
        let missing = host
            .call(HostCallRequest::new(
                "sqlite.query",
                json!({
                    "path": root.join("missing.db").to_string_lossy(),
                    "sql": "SELECT 1",
                    "params": []
                }),
            ))
            .await
            .unwrap_err();
        assert_eq!(missing.code, "not_found");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn root_environment_resolution_does_not_read_undeclared_env() {
        let base = temp_dir("env");
        let home = base.join("home");
        let env_dir = base.join("envdir");
        std::fs::create_dir_all(home.join(".demo")).unwrap();
        std::fs::create_dir_all(&env_dir).unwrap();
        let env = RootEnvironment {
            home: Some(home.clone()),
            app_config: vec![base.join("config")],
            ..Default::default()
        };
        let policy = PermissionPolicy {
            family: PluginFamily::LocalCollector,
            allowed_roots: vec![
                crate::plugin_runtime::policy::RootRule {
                    base: crate::plugin_runtime::policy::RootBase::Home,
                    env: None,
                    fallback_rel: None,
                    rel: ".demo".into(),
                },
                crate::plugin_runtime::policy::RootRule {
                    base: crate::plugin_runtime::policy::RootBase::AppConfig,
                    env: None,
                    fallback_rel: None,
                    rel: "Demo".into(),
                },
            ],
            ..PermissionPolicy::empty(PluginFamily::LocalCollector)
        };
        let roots = policy.resolve_roots(&env, &[]);
        assert!(roots.contains(&home.join(".demo")));
        assert!(roots.contains(&base.join("config").join("Demo")));
        let _ = std::fs::remove_dir_all(&base);
    }
}
