//! Admin-only real local package installation & live package compatibility.
//!
//! Unlike `/api/plugins/package/inspect` (offline inspection that grants no
//! authorization), these endpoints stage packages into the content-addressed
//! artifact store, run the plugin center verification pipeline, require explicit
//! administrator approval with revision CAS + unsigned/permission-change
//! acknowledgement, persist install records, and mount/synchronize the runner.
//! Direct ZIP URLs and GitHub `owner/repo` / release URLs are fetched server-side
//! with SSRF guards, size bounds, timeouts, proxy policy, and optional SHA-256 pin.

#[cfg(feature = "sqlite-kv")]
use axum::http::header;
use axum::{
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
#[cfg(feature = "sqlite-kv")]
use serde::Deserialize;
#[cfg(any(test, feature = "sqlite-kv"))]
use serde_json::json;
use serde_json::Value;
#[cfg(any(test, feature = "sqlite-kv"))]
use sha2::{Digest, Sha256};

use super::super::common::{error_response, verify_admin_principal};
#[cfg(feature = "sqlite-kv")]
use super::center;
use crate::api::openai::AppState;
#[cfg(feature = "sqlite-kv")]
use crate::plugin_package::center::{
    local_package_max_bytes, LocalPackagePreviewRecord, PluginState, VersionActionInput,
};

type ReplyError = (StatusCode, Json<Value>);
type Reply = Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), ReplyError>;

#[cfg(feature = "sqlite-kv")]
const MAX_URL_JSON_BODY: usize = 16 * 1024;
#[cfg(feature = "sqlite-kv")]
const ARCHIVE_FETCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

#[cfg(feature = "sqlite-kv")]
fn reply(data: Value) -> ([(axum::http::HeaderName, &'static str); 1], Json<Value>) {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "success": true, "data": data })),
    )
}

async fn require_storage_admin(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, ReplyError> {
    let (_, actor, _, _) = verify_admin_principal(state, headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        if !state.alert_store.supports_plugin_metadata() {
            return Err(error_response(
                "Plugin local installation requires local SQLite transactional storage",
                StatusCode::SERVICE_UNAVAILABLE,
            ));
        }
        Ok(actor)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = actor;
        Err(error_response(
            "Plugin local installation requires local SQLite transactional storage",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

#[cfg(any(test, feature = "sqlite-kv"))]
fn check_sha256_pin(bytes: &[u8], expected: Option<&str>) -> Result<(), ReplyError> {
    let Some(raw) = expected.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(error_response(
            "Expected package sha256 must be 64 hex characters",
            StatusCode::BAD_REQUEST,
        ));
    }
    let actual = hex::encode(Sha256::digest(bytes));
    if !actual.eq_ignore_ascii_case(raw) {
        return Err(error_response(
            "Package SHA-256 does not match the expected pin",
            StatusCode::UNPROCESSABLE_ENTITY,
        ));
    }
    Ok(())
}

#[cfg(feature = "sqlite-kv")]
fn preview_json(record: LocalPackagePreviewRecord, origin: &str) -> Value {
    let preview_value = serde_json::to_value(&record.preview).unwrap_or(Value::Null);
    json!({
        "mode": "local_package_preview",
        "origin": origin,
        "install_approved": false,
        "preview": preview_value,
        "expected_preview_revision": record.preview.preview_revision,
        "expected_install_revision": record.expected_install_revision,
        "previous_permissions": record.previous_permissions,
        "permission_change": record.permission_change_from.is_some(),
        "permission_change_from": record.permission_change_from,
    })
}

#[cfg(feature = "sqlite-kv")]
async fn read_json_body<T: serde::de::DeserializeOwned>(request: Request) -> Result<T, ReplyError> {
    let body = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        axum::body::to_bytes(request.into_body(), MAX_URL_JSON_BODY),
    )
    .await
    .map_err(|_| error_response("Request body timed out", StatusCode::REQUEST_TIMEOUT))?
    .map_err(|_| error_response("Invalid request body", StatusCode::BAD_REQUEST))?;
    serde_json::from_slice(&body)
        .map_err(|_| error_response("Invalid JSON request body", StatusCode::BAD_REQUEST))
}

/// `POST /api/plugins/local-packages/preview` (body = ZIP bytes, Content-Type
/// application/zip or octet-stream, optional `X-Plugin-Sha256` pin).
pub(crate) async fn preview_local_package(
    State(state): State<AppState>,
    request: Request,
) -> Reply {
    let actor = require_storage_admin(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let content_type = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if content_type != "application/zip" && content_type != "application/octet-stream" {
            return Err(error_response(
                "Expected application/zip package upload",
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ));
        }
        let pin = request
            .headers()
            .get("x-plugin-sha256")
            .map(|value| {
                value.to_str().map(str::to_owned).map_err(|_| {
                    error_response("Invalid X-Plugin-Sha256 header", StatusCode::BAD_REQUEST)
                })
            })
            .transpose()?;
        let max_bytes = local_package_max_bytes();
        if request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .is_some_and(|declared| declared > max_bytes as u64)
        {
            return Err(error_response(
                "Plugin package exceeds size limit",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        let bytes = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            axum::body::to_bytes(request.into_body(), max_bytes + 1),
        )
        .await
        .map_err(|_| error_response("Plugin upload timed out", StatusCode::REQUEST_TIMEOUT))?
        .map_err(|_| {
            error_response(
                "Could not read plugin package upload",
                StatusCode::BAD_REQUEST,
            )
        })?;
        if bytes.len() > max_bytes {
            return Err(error_response(
                "Plugin package exceeds size limit",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        check_sha256_pin(&bytes, pin.as_deref())?;

        let permit = center::acquire(
            &center::PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let record = center::call_registry(&state, Some(permit), move |registry| {
            registry.preview_local_package(&bytes, actor)
        })
        .await?;
        Ok(reply(preview_json(record, "local_upload")))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(error_response(
            "Plugin local installation requires sqlite-kv feature",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

#[cfg(feature = "sqlite-kv")]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemotePreviewRequest {
    url: String,
    #[serde(default)]
    sha256: Option<String>,
}

#[cfg(any(test, feature = "sqlite-kv"))]
fn owner_repo_slug(input: &str) -> Option<(String, String)> {
    let trimmed = input.trim().trim_end_matches('/');
    let (owner, repo) = trimmed.split_once('/')?;
    if repo.contains('/') {
        return None;
    }
    let valid = |part: &str| {
        !part.is_empty()
            && part.len() <= 100
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    (valid(owner) && valid(repo)).then(|| (owner.to_owned(), repo.to_owned()))
}

/// Extract `(owner, repo, tag)` from GitHub repo or release HTML URLs. Direct
/// asset URLs (`/releases/download/...`) are returned as `None` so they are
/// downloaded directly.
#[cfg(any(test, feature = "sqlite-kv"))]
fn github_release_target(raw_url: &str) -> Option<(String, String, Option<String>)> {
    let parsed = url::Url::parse(raw_url).ok()?;
    if parsed.scheme() != "https" || parsed.host_str()? != "github.com" {
        return None;
    }
    let segments: Vec<&str> = parsed.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    let (owner, repo) = owner_repo_slug(&format!("{}/{}", segments[0], segments[1]))?;
    if segments.len() == 2 {
        return Some((owner, repo, None));
    }
    if segments.get(2).copied() != Some("releases") {
        return None;
    }
    match segments.get(3).copied() {
        None | Some("latest") => Some((owner, repo, None)),
        Some("tag") if segments.get(4).is_some() => {
            let tag = (*segments.get(4)?).to_owned();
            Some((owner, repo, Some(tag)))
        }
        _ => None,
    }
}

#[cfg(any(test, feature = "sqlite-kv"))]
fn pick_github_zip_asset(release: &Value) -> Option<(String, String)> {
    let assets = release.get("assets").and_then(Value::as_array)?;
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let mut zips: Vec<&Value> = assets
        .iter()
        .filter(|asset| {
            asset
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.to_ascii_lowercase().ends_with(".zip"))
        })
        .collect();
    // Prefer wasm plugin bundles over helper/script archives when obvious.
    zips.sort_by_key(|asset| {
        let name = asset
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if name.contains("wasm32") {
            0u8
        } else if name.contains("source") {
            2u8
        } else {
            1u8
        }
    });
    let chosen = zips.first()?;
    let url = chosen.get("browser_download_url").and_then(Value::as_str)?;
    let name = chosen
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("package.zip");
    if !url.starts_with("https://") {
        return None;
    }
    Some((url.to_owned(), format!("{tag} {name}")))
}

/// `POST /api/plugins/local-packages/preview-url` `{ url, sha256? }` — preview a
/// remote ZIP package (direct `.zip` URL, GitHub release/repo URL, or `owner/repo`).
pub(crate) async fn preview_remote_package(
    State(state): State<AppState>,
    request: Request,
) -> Reply {
    let actor = require_storage_admin(&state, request.headers()).await?;

    #[cfg(feature = "sqlite-kv")]
    {
        let input: RemotePreviewRequest = read_json_body(request).await?;
        let raw_url = input.url.trim();
        let direct_owner_repo =
            owner_repo_slug(raw_url).filter(|_| !raw_url.starts_with("https://"));
        let max_bytes = local_package_max_bytes();
        let archive_url: String;
        let bytes: Vec<u8>;

        if direct_owner_repo.is_some() || github_release_target(raw_url).is_some() {
            let (owner, repo, tag) = direct_owner_repo
                .map(|(owner, repo)| (owner, repo, None))
                .or_else(|| github_release_target(raw_url).map(|(o, r, t)| (o, r, t)))
                .ok_or_else(|| {
                    error_response("Invalid GitHub repository target", StatusCode::BAD_REQUEST)
                })?;
            let api_url = match tag {
                Some(tag) => {
                    format!("https://api.github.com/repos/{owner}/{repo}/releases/tags/{tag}")
                }
                None => format!("https://api.github.com/repos/{owner}/{repo}/releases/latest"),
            };
            let release_bytes = center::fetch_https_bounded_for_state(
                &state,
                api_url,
                4 * 1024 * 1024,
                std::time::Duration::from_secs(15),
            )
            .await
            .map_err(|_| {
                error_response(
                    "Could not fetch GitHub release metadata (rate limit, private repo, or no published release)",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let release: Value = serde_json::from_slice(&release_bytes).map_err(|_| {
                error_response("Invalid GitHub release JSON", StatusCode::BAD_GATEWAY)
            })?;
            let (asset_url, _label) = pick_github_zip_asset(&release).ok_or_else(|| {
                error_response(
                    "GitHub release has no downloadable .zip plugin asset",
                    StatusCode::UNPROCESSABLE_ENTITY,
                )
            })?;
            archive_url = asset_url.clone();
            bytes = center::fetch_https_bounded_for_state(
                &state,
                asset_url,
                max_bytes,
                ARCHIVE_FETCH_TIMEOUT,
            )
            .await?;
        } else if raw_url.starts_with("https://") {
            let path = url::Url::parse(raw_url)
                .ok()
                .map(|u| u.path().to_ascii_lowercase())
                .unwrap_or_default();
            if path.ends_with(".json") {
                return Err(error_response(
                    "Catalog .json URLs should be registered as plugin sources instead of direct packages",
                    StatusCode::BAD_REQUEST,
                ));
            }
            archive_url = raw_url.to_owned();
            bytes = center::fetch_https_bounded_for_state(
                &state,
                raw_url.to_owned(),
                max_bytes,
                ARCHIVE_FETCH_TIMEOUT,
            )
            .await?;
        } else {
            return Err(error_response(
                "Remote package URL must be an https:// URL or owner/repo",
                StatusCode::BAD_REQUEST,
            ));
        }

        check_sha256_pin(&bytes, input.sha256.as_deref())?;
        let permit = center::acquire(
            &center::PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let record = center::call_registry(&state, Some(permit), move |registry| {
            registry.preview_local_package(&bytes, actor)
        })
        .await?;
        let mut payload = preview_json(record, "remote_package");
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("archive_url".to_owned(), Value::String(archive_url));
        }
        Ok(reply(payload))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(error_response(
            "Plugin remote installation requires sqlite-kv feature",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

#[cfg(feature = "sqlite-kv")]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalApproveRequest {
    plugin_id: String,
    version: String,
    expected_preview_revision: u64,
    expected_install_revision: u64,
    #[serde(default)]
    acknowledge_unsigned: bool,
    #[serde(default)]
    confirm_permission_change: bool,
    #[serde(default)]
    enable: Option<bool>,
}

/// `POST /api/plugins/local-packages/approve` — approve staged local preview,
/// optionally enable/upgrade it to active and synchronize its runner (with
/// rollback on runner synchronization failure).
pub(crate) async fn approve_local_package(
    State(state): State<AppState>,
    request: Request,
) -> Reply {
    let actor = require_storage_admin(&state, request.headers()).await?;

    #[cfg(feature = "sqlite-kv")]
    {
        let input: LocalApproveRequest = read_json_body(request).await?;
        let _permit = center::acquire(
            &center::PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let prior = center::lookup_install_record(&state, input.plugin_id.clone()).await?;
        let id = input.plugin_id.clone();
        let version = input.version.clone();
        let approve_actor = actor.clone();
        let install = center::call_registry(&state, None, move |registry| {
            registry.approve_local_package(
                id,
                version,
                input.expected_preview_revision,
                input.expected_install_revision,
                input.acknowledge_unsigned,
                input.confirm_permission_change,
                approve_actor,
            )
        })
        .await?;

        let want_enabled = input.enable.unwrap_or(true);
        let mut current = install;
        if want_enabled
            && !(current.state == PluginState::Enabled
                && current.active_version.as_deref() == Some(input.version.as_str()))
        {
            let expect_rev = current.revision;
            let id_for_enable = input.plugin_id.clone();
            let ver_for_enable = input.version.clone();
            let enable_actor = actor.clone();
            let attempt_enable = center::call_registry(&state, None, move |registry| {
                registry.enable(
                    id_for_enable,
                    VersionActionInput {
                        version: ver_for_enable,
                        expected_revision: expect_rev,
                    },
                    enable_actor,
                )
            })
            .await;

            match attempt_enable {
                Ok(enabled_record) => {
                    current = enabled_record;
                }
                Err(_) => {
                    // Already enabled on an older version, or disabled with a
                    // different active version: move active version via upgrade.
                    let expect_rev = current.revision;
                    let id_for_upgrade = input.plugin_id.clone();
                    let ver_for_upgrade = input.version.clone();
                    let upgrade_actor = actor.clone();
                    let upgraded = center::call_registry(&state, None, move |registry| {
                        registry.upgrade(
                            id_for_upgrade,
                            VersionActionInput {
                                version: ver_for_upgrade,
                                expected_revision: expect_rev,
                            },
                            upgrade_actor,
                        )
                    })
                    .await?;
                    current = upgraded;
                    if current.state != PluginState::Enabled {
                        let expect_rev = current.revision;
                        let id_again = input.plugin_id.clone();
                        let ver_again = input.version.clone();
                        let again_actor = actor.clone();
                        current = center::call_registry(&state, None, move |registry| {
                            registry.enable(
                                id_again,
                                VersionActionInput {
                                    version: ver_again,
                                    expected_revision: expect_rev,
                                },
                                again_actor,
                            )
                        })
                        .await?;
                    }
                }
            }

            if let Err(error) = center::sync_plugin_runner(&state, input.plugin_id.clone()).await {
                center::restore_after_runner_sync_failure(
                    &state,
                    input.plugin_id.clone(),
                    prior,
                    current.revision,
                    actor,
                )
                .await;
                return Err(error);
            }
        }

        let (runner_attached, runtime_authorized) = center::runner_flags(&input.plugin_id);
        let enabled = current.enabled();
        Ok(reply(json!({
            "mode": "local_package_install",
            "install_approved": true,
            "enabled": enabled,
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": current,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(error_response(
            "Plugin local installation requires sqlite-kv feature",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

/// `GET /api/plugins/compatibility` — live package policy/digest/approval
/// compatibility and runner readiness for every non-uninstalled install record.
pub(crate) async fn compatibility_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let items = center::call_registry(&state, None, |registry| {
            registry.compatibility_items(|id| center::runner_flags(id))
        })
        .await?;
        let total = items.len();
        let package_compatible = items.iter().filter(|i| i.package_compatible).count();
        let runtime_ready = items.iter().filter(|i| i.runtime_ready).count();
        Ok(reply(json!({
            "mode": "live_plugin_compatibility",
            "total": total,
            "package_compatible": package_compatible,
            "package_incompatible": total - package_compatible,
            "runtime_ready": runtime_ready,
            "items": items,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(error_response(
            "Live plugin compatibility requires sqlite-kv storage",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_targets_and_asset_selection() {
        assert_eq!(
            owner_repo_slug("owner/repo"),
            Some(("owner".to_owned(), "repo".to_owned()))
        );
        assert_eq!(owner_repo_slug("owner/repo/sub"), None);
        assert_eq!(
            github_release_target("https://github.com/owner/repo/releases/tag/v1.2.0"),
            Some((
                "owner".to_owned(),
                "repo".to_owned(),
                Some("v1.2.0".to_owned())
            ))
        );
        assert_eq!(
            github_release_target("https://github.com/owner/repo/releases/download/v1/a.zip"),
            None
        );
        let release = json!({
            "tag_name": "v1.2.0",
            "assets": [
                { "name": "script.zip", "browser_download_url": "https://github.com/o/r/releases/download/v1.2.0/script.zip" },
                { "name": "plugin-1.2.0-wasm32-unknown-unknown.zip", "browser_download_url": "https://github.com/o/r/releases/download/v1.2.0/pkg.zip" }
            ]
        });
        let picked = pick_github_zip_asset(&release).unwrap();
        assert_eq!(
            picked.0,
            "https://github.com/o/r/releases/download/v1.2.0/pkg.zip"
        );
        assert_eq!(pick_github_zip_asset(&json!({"assets": []})), None);
    }

    #[test]
    fn sha256_pin_enforced_only_when_supplied() {
        let bytes = b"package-bytes";
        let digest = hex::encode(Sha256::digest(bytes));
        assert!(check_sha256_pin(bytes, None).is_ok());
        assert!(check_sha256_pin(bytes, Some(&digest.to_uppercase())).is_ok());
        assert!(check_sha256_pin(bytes, Some("zz")).is_err());
        assert!(check_sha256_pin(b"other", Some(&digest)).is_err());
    }
}
