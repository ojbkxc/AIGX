//! Site legal copy: admin-only edits and a minimal anonymous read model.

use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderName, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::common::{admin_id_from_session, record_audit, update_admin_config, verify_admin};
use crate::{api::openai::AppState, config::LegalSettings};

const MAX_TEXT_CHARS: usize = 16_000;
type PolicyReply = ([(HeaderName, &'static str); 1], Json<Value>);
type ApiError = (StatusCode, Json<Value>);

/// The PUT DTO deliberately requires all fields; omitted fields must not clear
/// another operator's document or reset visibility to defaults.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LegalUpdate {
    terms_enabled: bool,
    privacy_enabled: bool,
    terms_text: String,
    privacy_text: String,
    operator_location: Option<String>,
}

fn normalize_text(text: &str, label: &str) -> Result<String, String> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    if text.chars().take(MAX_TEXT_CHARS + 1).count() > MAX_TEXT_CHARS {
        return Err(format!("{label}最多 {MAX_TEXT_CHARS} 字符"));
    }
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    {
        return Err(format!("{label}包含不支持的控制字符"));
    }
    if text.trim().is_empty() {
        Ok(String::new())
    } else {
        Ok(text)
    }
}

fn operator_location(value: &str) -> Result<&str, String> {
    match value {
        "" | "singapore" => Ok(value),
        _ => Err("不支持的运营方所在地".to_string()),
    }
}

fn public_view(s: &LegalSettings) -> Value {
    json!({
        "terms_enabled": s.terms_enabled,
        "privacy_enabled": s.privacy_enabled,
        "terms_text": if s.terms_enabled { s.terms_text.as_str() } else { "" },
        "privacy_text": if s.privacy_enabled { s.privacy_text.as_str() } else { "" },
        "operator_location": if s.terms_enabled || s.privacy_enabled {
            operator_location(&s.operator_location).unwrap_or("")
        } else {
            ""
        },
    })
}

fn audit_view(s: &LegalSettings) -> Value {
    json!({
        "terms_enabled": s.terms_enabled,
        "privacy_enabled": s.privacy_enabled,
        "terms_custom": !s.terms_text.is_empty(),
        "privacy_custom": !s.privacy_text.is_empty(),
        "operator_location": s.operator_location,
    })
}

fn reply(data: Value) -> PolicyReply {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "success": true, "data": data })),
    )
}

pub(crate) async fn get_public(State(state): State<AppState>) -> PolicyReply {
    let config = state.config_manager.get().await;
    reply(public_view(&config.legal))
}

pub(crate) async fn get_admin(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<PolicyReply, ApiError> {
    let config = verify_admin(&state, &headers).await?;
    Ok(reply(json!(config.legal)))
}

pub(crate) async fn put_admin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<LegalUpdate>,
) -> Result<PolicyReply, ApiError> {
    let mut snapshots = None;
    let config = update_admin_config(&state, &headers, |config| {
        let next = LegalSettings {
            terms_enabled: body.terms_enabled,
            privacy_enabled: body.privacy_enabled,
            terms_text: normalize_text(&body.terms_text, "使用条款")?,
            privacy_text: normalize_text(&body.privacy_text, "隐私政策")?,
            operator_location: match &body.operator_location {
                Some(value) => operator_location(value)?.to_owned(),
                None => config.legal.operator_location.clone(),
            },
        };
        snapshots = Some((audit_view(&config.legal), audit_view(&next)));
        config.legal = next;
        Ok(())
    })
    .await?;
    if let Some((before, after)) = snapshots {
        record_audit(
            &state,
            &admin_id_from_session(&state, &headers).await,
            "legal.update",
            "legal-settings",
            Some(before),
            Some(after),
        );
    }
    Ok(reply(json!(config.legal)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_document_is_not_public_even_with_a_saved_draft() {
        let value = public_view(&LegalSettings {
            terms_enabled: false,
            terms_text: "private draft".into(),
            privacy_text: "public text".into(),
            ..LegalSettings::default()
        });
        assert_eq!(value["terms_enabled"], false);
        assert_eq!(value["terms_text"], "");
        assert_eq!(value["privacy_enabled"], true);
        assert_eq!(value["privacy_text"], "public text");
    }

    #[test]
    fn operator_location_is_opt_in_and_never_exposes_an_unsupported_value() {
        assert!(operator_location("singapore").is_ok());
        assert!(operator_location("Company Name").is_err());
        let mut settings = LegalSettings {
            operator_location: "singapore".into(),
            ..LegalSettings::default()
        };
        assert_eq!(public_view(&settings)["operator_location"], "singapore");
        settings.terms_enabled = false;
        settings.privacy_enabled = false;
        assert_eq!(public_view(&settings)["operator_location"], "");
        settings.terms_enabled = true;
        settings.operator_location = "unknown".into();
        assert_eq!(public_view(&settings)["operator_location"], "");
    }

    #[test]
    fn normalizes_line_endings_and_limits_unicode_characters() {
        assert_eq!(normalize_text(" 甲\r\n乙  ", "文档").unwrap(), " 甲\n乙  ");
        assert_eq!(normalize_text("  \n ", "文档").unwrap(), "");
        assert!(normalize_text(&"条".repeat(MAX_TEXT_CHARS), "文档").is_ok());
        assert!(normalize_text(&"条".repeat(MAX_TEXT_CHARS + 1), "文档").is_err());
        assert!(normalize_text("first\0second", "文档").is_err());
    }

    #[test]
    fn old_configs_keep_builtin_documents_and_put_requires_both_documents() {
        let config: crate::config::AppConfig = toml::from_str("").unwrap();
        assert_eq!(
            public_view(&config.legal),
            json!({
                "terms_enabled": true, "privacy_enabled": true, "terms_text": "", "privacy_text": "",
                "operator_location": "",
            })
        );
        assert!(serde_json::from_value::<LegalUpdate>(json!({"privacy_enabled": false})).is_err());
    }
}
