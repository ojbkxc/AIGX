//! 模型行为指纹检测管理 API（对齐 Agent2API v3.7.4 `api/model_fingerprint.rs`）：
//!
//!   GET  /api/models/fingerprint/status         查询本地指纹参考库状态、模型列表与示例探针
//!   POST /api/models/fingerprint/refresh        检查并下载 / 更新本地指纹参考库
//!   POST /api/models/fingerprint/challenges     生成 1..=3 条跨语言随机整数探针
//!   POST /api/models/fingerprint/analyze        本地比对 1..=3 轮探针回答并输出候选排序
//!   GET  /api/models/fingerprint/records        读取全部已固化的模型指纹标记
//!   POST /api/models/fingerprint/records        持久化保存或覆盖单条模型指纹标记
//!   POST /api/models/fingerprint/records/delete 删除单条已固化的模型指纹标记
//!
//! 探针的实际模型调用仍直接走 `POST /api/models/test`（共用渠道钉住、代理覆盖、
//! 协议互转、`is_test` 记账），本模块负责参考库生命周期、探针生成、本地评分与
//! 结果持久化，不直接发起任何上游模型对话。
//!
//! 响应壳与 AIGX 管理面一致：成功 `{success:true, data:{...}}`；请求体/参数错误
//! `{success:false, error}` + 4xx。参考库下载失败按 A2A 口径返回 `data.updated=false`
//! 与 `data.status.error`（不伪造 ready），由前端明确展示失败原因。

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_admin};
use crate::model::fingerprint::{self, records::SavedFingerprintRecord, ProbeOutput};

#[derive(Deserialize)]
struct ChallengesRequest {
    #[serde(default = "default_challenge_count")]
    count: usize,
    #[serde(default)]
    used_lengths: Vec<u64>,
}

fn default_challenge_count() -> usize {
    3
}

#[derive(Debug, Deserialize)]
struct AnalyzeRequest {
    outputs: Vec<ProbeOutput>,
    #[serde(default)]
    reference_model: Option<String>,
}

#[derive(Deserialize)]
struct DeleteRecordRequest {
    provider: String,
    model: String,
}

fn ok_data(data: Value) -> Json<Value> {
    Json(json!({ "success": true, "data": data }))
}

/// 与 A2A `http::parse_body` 同口径：空请求体视为 `{}`，非法 JSON 返回 400。
fn parse_body(bytes: &[u8]) -> Result<Value, (StatusCode, Json<Value>)> {
    let text = String::from_utf8_lossy(bytes).trim().to_string();
    if text.is_empty() {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    serde_json::from_str(&text).map_err(|err| {
        error_response(
            &format!("请求体不是合法 JSON：{err}"),
            StatusCode::BAD_REQUEST,
        )
    })
}

fn parse_request<T: for<'de> Deserialize<'de>>(
    body: &Bytes,
) -> Result<T, (StatusCode, Json<Value>)> {
    let payload = parse_body(body)?;
    serde_json::from_value(payload)
        .map_err(|err| error_response(&format!("请求体格式错误：{err}"), StatusCode::BAD_REQUEST))
}

fn record_error_response(err: fingerprint::records::RecordError) -> (StatusCode, Json<Value>) {
    let status = match &err {
        fingerprint::records::RecordError::Invalid(_) => StatusCode::BAD_REQUEST,
        fingerprint::records::RecordError::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    error_response(&err.to_string(), status)
}

/// GET /api/models/fingerprint/status
pub async fn handle_fingerprint_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let status = fingerprint::store::status(&state.data_dir);
    Ok(ok_data(json!({
        "status": status,
        "sample_probe": fingerprint::challenge::sample_probe_prompt(),
    })))
}

/// POST /api/models/fingerprint/refresh
pub async fn handle_fingerprint_refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let result = match state.egress.client(None) {
        Ok(client) => fingerprint::store::refresh(&state.data_dir, client.as_ref()).await,
        Err(err) => {
            fingerprint::store::failure(&state.data_dir, format!("构造出口客户端失败：{err}"))
        }
    };
    Ok(ok_data(json!({
        "updated": result.updated,
        "message": result.message,
        "status": result.status,
        "sample_probe": fingerprint::challenge::sample_probe_prompt(),
    })))
}

/// POST /api/models/fingerprint/challenges
pub async fn handle_fingerprint_challenges(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let req: ChallengesRequest = parse_request(&body)?;
    match fingerprint::challenge::generate_challenges(req.count, &req.used_lengths) {
        Ok(challenges) => Ok(ok_data(json!({ "challenges": challenges }))),
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/models/fingerprint/analyze
pub async fn handle_fingerprint_analyze(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let req: AnalyzeRequest = parse_request(&body)?;
    let client = state.egress.client(None).map_err(|err| {
        error_response(
            &format!("构造出口客户端失败：{err}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    match fingerprint::analyze(
        &req.outputs,
        req.reference_model.as_deref(),
        &state.data_dir,
        client.as_ref(),
    )
    .await
    {
        Ok(analysis) => Ok(ok_data(json!({
            "analysis": analysis,
            "status": fingerprint::store::status(&state.data_dir),
        }))),
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// GET /api/models/fingerprint/records
pub async fn handle_fingerprint_records(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let records = fingerprint::records::list(state.alert_store.as_ref())
        .map_err(|err| error_response(&err, StatusCode::INTERNAL_SERVER_ERROR))?;
    let status = fingerprint::store::status(&state.data_dir);
    Ok(ok_data(json!({
        "records": records,
        "bank_built_at": status.built_at,
    })))
}

/// POST /api/models/fingerprint/records
pub async fn handle_fingerprint_save_record(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let record: SavedFingerprintRecord = parse_request(&body)?;
    match fingerprint::records::upsert(state.alert_store.as_ref(), record) {
        Ok(saved) => Ok(ok_data(json!({ "record": saved }))),
        Err(err) => Err(record_error_response(err)),
    }
}

/// POST /api/models/fingerprint/records/delete
pub async fn handle_fingerprint_delete_record(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let req: DeleteRecordRequest = parse_request(&body)?;
    match fingerprint::records::delete(state.alert_store.as_ref(), &req.provider, &req.model) {
        Ok(deleted) => Ok(ok_data(json!({ "deleted": deleted }))),
        Err(err) => Err(record_error_response(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_body_accepts_empty_and_rejects_invalid_json() {
        assert_eq!(parse_body(b"  ").unwrap(), json!({}));
        assert_eq!(parse_body(br#"{"count":2}"#).unwrap(), json!({"count": 2}));
        let (status, Json(body)) = parse_body(b"{oops").unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["success"], json!(false));
    }

    #[test]
    fn parse_request_defaults_challenge_count_and_validates_fields() {
        let req: ChallengesRequest =
            parse_request(&Bytes::from_static(br#"{"used_lengths":[300]}"#)).expect("defaults");
        assert_eq!(req.count, 3);
        assert_eq!(req.used_lengths, vec![300]);
        let (status, Json(body)) =
            parse_request::<AnalyzeRequest>(&Bytes::from_static(b"{}")).unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["success"], json!(false));
    }

    #[test]
    fn record_error_maps_invalid_to_400_and_storage_to_500() {
        let (status, _) = record_error_response(fingerprint::records::RecordError::Invalid(
            "bad".to_string(),
        ));
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = record_error_response(fingerprint::records::RecordError::Storage(
            "disk".to_string(),
        ));
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn save_record_request_accepts_frontend_payload_shapes() {
        let full: SavedFingerprintRecord = parse_request(&Bytes::from_static(
            br#"{"provider":"anthropic","model":"claude-opus-4-6","verdict":"match","top_model":"Claude Opus 4.6","probability":0.95,"summary":"fingerprint match","reference_model":null,"bank_built_at":"2026-12-18","updated_at_ms":1766000000000}"#,
        ))
        .expect("full frontend payload");
        assert_eq!(full.provider, "anthropic");
        assert_eq!(full.verdict, "match");

        // 可选字段可省略；verdict 的业务校验在 records::upsert 中完成（400）。
        let minimal: SavedFingerprintRecord = parse_request(&Bytes::from_static(
            br#"{"provider":"p","model":"m","verdict":"error"}"#,
        ))
        .expect("structure parses; verdict is validated by records::upsert");
        assert_eq!(minimal.verdict, "error");
        assert_eq!(minimal.top_model, "");
    }

    #[test]
    fn delete_record_request_requires_provider_and_model() {
        let req: DeleteRecordRequest = parse_request(&Bytes::from_static(
            br#"{"provider":"anthropic","model":"claude-opus-4-6"}"#,
        ))
        .expect("valid delete request");
        assert_eq!(req.provider, "anthropic");
        assert_eq!(req.model, "claude-opus-4-6");

        let (status, Json(body)) = parse_request::<DeleteRecordRequest>(&Bytes::from_static(
            br#"{"provider":"anthropic"}"#,
        ))
        .err()
        .expect("missing model must be rejected");
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["success"], json!(false));
    }

    #[test]
    fn every_fingerprint_handler_requires_admin() {
        let source = include_str!("model_fingerprint.rs");
        for name in [
            "handle_fingerprint_status",
            "handle_fingerprint_refresh",
            "handle_fingerprint_challenges",
            "handle_fingerprint_analyze",
            "handle_fingerprint_records",
            "handle_fingerprint_save_record",
            "handle_fingerprint_delete_record",
        ] {
            let start = source
                .find(&format!("pub async fn {name}"))
                .unwrap_or_else(|| panic!("missing handler {name}"));
            let rest = &source[start..];
            let end = rest.find("\n}\n").unwrap_or(rest.len());
            let body = &rest[..end];
            assert!(
                body.contains("verify_admin(&state, &headers).await?"),
                "{name} must call verify_admin"
            );
            assert!(
                !body.contains("verify_user"),
                "{name} must not fall back to verify_user"
            );
        }
    }
}
