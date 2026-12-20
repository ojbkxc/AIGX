use super::io::redact_url_credentials;
use super::SecurityPolicyConfig;

/// v3.5.1：换渠道上限口径 = 默认 32 / 上界 100（进程快照随账号池删除；
/// 写入侧的钳制仍按上界，见 `api::admin::settings`）。
#[test]
fn retry_switch_count_defaults_and_bounds() {
    assert_eq!(super::DEFAULT_RETRY_SWITCH_COUNT, 32);
    assert_eq!(super::RETRY_MAX_SWITCH_COUNT, 100);
    assert_eq!(super::MAX_SWITCH_ATTEMPTS, 101);
    // 默认配置里的值必须跟默认常量一致（两边写死会漂）
    let cfg = super::AppConfig::default();
    assert_eq!(cfg.usage.retry_switch_count, 32);
    // 设置页写入侧按上界钳制（与 `set_retry_switch_count` 删除前的口径一致）
    assert_eq!(101u32.min(super::RETRY_MAX_SWITCH_COUNT), 100);
    assert_eq!(7u32.min(super::RETRY_MAX_SWITCH_COUNT), 7);
}

/// F1/F4：Hub 兜底开关默认 **true**（存量兼容）；Gemini 首事件窗口默认
/// **0 = 继承全局**。显式 `false`/90 必须保留（TOML 缺键才走 default）。
#[test]
fn hub_fallback_and_gemini_window_defaults() {
    let cfg = super::AppConfig::default();
    assert!(
        cfg.usage.hub_fallback_enabled,
        "默认必须开，避免破坏存量部署"
    );
    assert_eq!(cfg.usage.gemini_first_event_timeout_secs, 0);

    let missing: super::AppConfig = toml::from_str("").unwrap();
    assert!(missing.usage.hub_fallback_enabled, "缺键 → 默认开");
    assert_eq!(missing.usage.gemini_first_event_timeout_secs, 0);

    let explicit: super::AppConfig = toml::from_str(
        "[usage]\nhub_fallback_enabled = false\ngemini_first_event_timeout_secs = 90\n",
    )
    .unwrap();
    assert!(!explicit.usage.hub_fallback_enabled, "显式 false 必须保留");
    assert_eq!(explicit.usage.gemini_first_event_timeout_secs, 90);
}

/// captcha provider 归一化：大小写/空白容忍，未知值回落自托管的 altcha
/// （配置手滑不能把登录打到第三方）；site key 去空白。
#[test]
fn security_policy_normalizes_captcha_provider() {
    let mut cfg = SecurityPolicyConfig {
        captcha_provider: " Turnstile ".to_string(),
        turnstile_site_key: "  site-key  ".to_string(),
        ..SecurityPolicyConfig::default()
    };
    let normalized = cfg.normalized();
    assert_eq!(normalized.captcha_provider, "turnstile");
    assert_eq!(normalized.turnstile_site_key, "site-key");

    cfg.captcha_provider = "hcaptcha".to_string();
    assert_eq!(
        cfg.normalized().captcha_provider,
        "altcha",
        "未知提供方回落 altcha"
    );

    cfg.captcha_provider = String::new();
    assert_eq!(cfg.normalized().captcha_provider, "altcha");
}

#[test]
fn redacts_database_credentials_in_logs() {
    assert_eq!(
        redact_url_credentials("postgres://user:secret@127.0.0.1:5432/db"),
        "postgres://***@127.0.0.1:5432/db"
    );
    assert_eq!(
        redact_url_credentials("postgres://127.0.0.1:5432/db"),
        "postgres://127.0.0.1:5432/db"
    );
    assert_eq!(redact_url_credentials(""), "");
    assert_eq!(
        redact_url_credentials("not a url"),
        "<invalid database url>"
    );
}

#[test]
fn retry_status_codes_are_cleaned_and_queryable() {
    super::set_retry_on_status_codes(vec![402, 402, 99, 700, 404]);
    assert!(super::is_retry_status(402));
    assert!(super::is_retry_status(404));
    // 越界状态码被丢弃
    assert!(!super::is_retry_status(99));
    assert!(!super::is_retry_status(700));
    // 恢复默认，避免影响其它用例
    super::set_retry_on_status_codes(vec![402]);
}

#[test]
fn cline_overrides_merge_case_insensitively_and_can_drop_headers() {
    let base = vec![
        ("user-agent".to_string(), "Cline/3.0.62".to_string()),
        ("x-client-type".to_string(), "cline-sdk".to_string()),
        ("x-title".to_string(), "Cline".to_string()),
    ];
    let overrides = vec![
        // 改大小写写法也必须把默认那条撑掉（不能变成两条同名头）
        ("User-Agent".to_string(), "Cline/3.0.99".to_string()),
        // 空串 = 这个头不发
        ("x-title".to_string(), String::new()),
        // 覆盖表里没有的键 = 新增自定义头
        ("x-custom".to_string(), "1".to_string()),
    ];
    let merged = super::runtime::merge_cline_header_overrides(base, &overrides);
    let ua: Vec<&(String, String)> = merged
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("user-agent"))
        .collect();
    assert_eq!(ua.len(), 1, "同名头只能保留覆盖后的那一条");
    assert_eq!(ua[0].1, "Cline/3.0.99");
    assert!(!merged.iter().any(|(name, _)| name == "x-title"));
    assert!(merged
        .iter()
        .any(|(name, value)| name == "x-custom" && value == "1"));
    // 没被覆盖的默认头原样保留
    assert!(merged
        .iter()
        .any(|(name, value)| name == "x-client-type" && value == "cline-sdk"));
}

#[test]
fn cline_overrides_cannot_replace_fixed_headers() {
    let base = vec![("x-title".to_string(), "Cline".to_string())];
    let overrides = vec![
        ("Authorization".to_string(), "Bearer stolen".to_string()),
        ("content-type".to_string(), "text/plain".to_string()),
    ];
    let merged = super::runtime::merge_cline_header_overrides(base, &overrides);
    assert_eq!(merged.len(), 1, "固定头不会被覆盖表写入");
    assert_eq!(merged[0].0, "x-title");
}

// ── #41：`AIGX_*` 环境变量覆盖的两条分支 ──────────────────────────
//
// 用假表（函数指针）而不是 `std::env::set_var`：后者是全进程共享状态，
// 并行用例互相污染必出顺序依赖假红。

/// 假环境表：只给 #41 关心的三个键，其余一律「没设」。
///
/// 三个值各钉一条语义：端口＝正常覆盖生效；时区 `99`＝越界（合法区间
/// `-12..=14`）必须静默忽略；`max_request_body_mb = 0`＝非法必须静默忽略。
fn fake_env(key: &str) -> Option<String> {
    match key {
        "AIGX_SERVER__PORT" => Some("9527".to_string()),
        "AIGX_REPORT__TIMEZONE_OFFSET" => Some("99".to_string()),
        "AIGX_USAGE__MAX_REQUEST_BODY_MB" => Some("0".to_string()),
        _ => None,
    }
}

/// 首启（配置文件不存在）也必须应用 env 覆盖，并把**覆盖后的结果**落盘。
///
/// 修前这一支直接存 `AppConfig::default()`，整套 `AIGX_*` 覆盖要等第二次
/// 启动（文件已存在，走 load）才生效——容器首启 / e2e 子进程带
/// `AIGX_SERVER__PORT` 起来照样监听 8080（qa-e2e 在 #34 集成测试首跑暴露）。
#[tokio::test]
async fn first_start_applies_env_overrides_and_persists_them() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    let manager = super::ConfigManager::new_with(Some(path.clone()), fake_env).await;

    let config = manager.get().await;
    assert_eq!(config.server.port, 9527, "首启必须吃到 env 端口");
    assert_eq!(
        config.report.timezone_offset,
        super::REPORT_TZ_DEFAULT_OFFSET,
        "越界偏移要静默回落缺省"
    );
    assert_eq!(
        config.usage.max_request_body_mb,
        super::default_max_request_body_mb(),
        "非法值（0）要静默回落缺省"
    );

    // 落盘的是覆盖后的结果（A1 语义）：端口进了文件，被拒的越界值没进。
    let content = std::fs::read_to_string(&path).expect("首启必须生成配置文件");
    assert!(
        content.contains("port = 9527"),
        "env 值要写进首启生成的 config.toml，实际内容：{content}"
    );
    assert!(
        !content.contains("timezone_offset = 99"),
        "被忽略的越界偏移不得落盘，实际内容：{content}"
    );
}

/// 没有 env 时首启行为不变：仍生成文件、仍是缺省值。
#[tokio::test]
async fn first_start_without_env_keeps_defaults_and_creates_file() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    let manager = super::ConfigManager::new_with(Some(path.clone()), |_| None).await;

    assert!(path.exists(), "首启仍要生成默认配置文件");
    let config = manager.get().await;
    assert_eq!(config.server.port, super::default_port());
    assert_eq!(
        config.report.timezone_offset,
        super::REPORT_TZ_DEFAULT_OFFSET
    );
}

/// P0：配置文件含 session_secret 等敏感数据——首启生成与 update
/// 落盘都必须是 0600（tmp 先 0600 再 rename，权限位随 rename 保留）。
#[cfg(unix)]
#[tokio::test]
async fn config_file_persisted_0600() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    let manager = super::ConfigManager::new_with(Some(path.clone()), |_| None).await;
    manager.update(super::AppConfig::default()).await.unwrap();
    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "配置文件（含凭据）必须是 0600");
}

/// P2 回归：两个并发保存各自只改自己那段字段 —— `try_update` 的
/// 字段级读-改-写不能让后写者用旧快照覆盖前者的改动（原 `update()`
/// 整包覆盖时的经典丢更新）。
#[tokio::test]
async fn try_update_concurrent_writers_do_not_lose_updates() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    let manager =
        std::sync::Arc::new(super::ConfigManager::new_with(Some(path.clone()), |_| None).await);

    // 两个写者各改一段互不相交的字段，用 barrier 制造并发窗口
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
    let mut handles = Vec::new();
    for which in ["a", "b"] {
        let manager = manager.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            manager
                .try_update(move |config| {
                    if which == "a" {
                        config.server.port = 1111;
                    } else {
                        config.report.timezone_offset = 3;
                    }
                    Ok::<_, std::convert::Infallible>(())
                })
                .await
                .unwrap();
        }));
    }
    for handle in handles {
        handle.await.unwrap();
    }

    let config = manager.get().await;
    assert_eq!(config.server.port, 1111, "A 的改动不能被 B 覆盖");
    assert_eq!(config.report.timezone_offset, 3, "B 的改动不能被 A 覆盖");
    // 落盘内容与内存一致（不是只改了内存）
    let reloaded = super::ConfigManager::new_with(Some(path), |_| None)
        .await
        .get()
        .await;
    assert_eq!(reloaded.server.port, 1111);
    assert_eq!(reloaded.report.timezone_offset, 3);
}

/// P2 回归：闭包拒绝（400 类）时配置既不动也不落盘。
#[tokio::test]
async fn try_update_rejection_leaves_config_untouched() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    let manager = super::ConfigManager::new_with(Some(path.clone()), |_| None).await;
    let before = manager.get().await.server.port;
    let outcome = manager
        .try_update(|config| {
            config.server.port = 2222;
            Err::<(), _>("不允许".to_string())
        })
        .await;
    assert!(matches!(
        outcome,
        Err(super::ConfigUpdateError::Rejected(_))
    ));
    assert_eq!(manager.get().await.server.port, before, "内存不得被改动");
    let reloaded = super::ConfigManager::new_with(Some(path), |_| None)
        .await
        .get()
        .await;
    assert_eq!(reloaded.server.port, before, "拒绝的写入不得落盘");
}

/// 另一条分支不能退化：文件值打底、env 覆盖，且**不重写**已有文件。
#[tokio::test]
async fn existing_config_still_lets_env_override_file_value() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    std::fs::write(&path, "[server]\nport = 7777\n").unwrap();

    let manager = super::ConfigManager::new_with(Some(path.clone()), fake_env).await;
    assert_eq!(manager.get().await.server.port, 9527, "env 仍要覆盖文件值");
    assert!(
        std::fs::read_to_string(&path)
            .unwrap()
            .contains("port = 7777"),
        "走 load 分支不得改写已存在的配置文件"
    );
}

// ── 品牌地址校验（面板名称/Logo/favicon，防 XSS）──────────────

#[test]
fn brand_url_accepts_http_https_and_site_paths() {
    for ok in [
        "https://cdn.example.com/logo.png",
        "http://example.com/a/b?x=1",
        "/logo.png",
        "/assets/brand-abc123.png",
    ] {
        assert_eq!(
            super::validate_brand_url(ok).as_deref(),
            Ok(ok),
            "应接受合法品牌地址：{ok}"
        );
    }
}

#[test]
fn brand_url_rejects_executable_and_ambiguous_forms() {
    for bad in [
        "",
        "javascript:alert(1)",
        "JavaScript:alert(1)",
        "data:image/png;base64,AAAA",
        "vbscript:msgbox(1)",
        "//evil.example.com/logo.png",
        "/javascript:alert(1)",
        "logo.png",
        "ftp://example.com/logo.png",
        "https://",
        "  /logo.png",
        "/logo with space.png",
    ] {
        assert!(
            super::validate_brand_url(bad).is_err(),
            "必须拒绝品牌地址：{bad:?}"
        );
    }
}

#[test]
fn admin_config_defaults_brand_and_round_trips_toml() {
    let cfg = super::AdminConfig::default();
    assert_eq!(cfg.panel_name, "AIGX");
    assert_eq!(cfg.logo_url, "/logo.png");
    assert!(cfg.favicon_url.is_none());
    // 旧配置文件（无品牌字段）反序列化后取默认值，零迁移
    let old: super::AdminConfig =
        toml::from_str("session_secret = \"s\"\nsession_ttl_hours = 12\n").unwrap();
    assert_eq!(old.panel_name, "AIGX");
    assert_eq!(old.logo_url, "/logo.png");
    assert_eq!(old.session_ttl_hours, 12);
}

#[test]
fn server_config_admin_bind_defaults_none_and_parses_optional() {
    assert!(super::ServerConfig::default().admin_bind.is_none());
    let parsed: super::ServerConfig = toml::from_str("admin_bind = \"127.0.0.1:9528\"\n").unwrap();
    assert_eq!(parsed.admin_bind.as_deref(), Some("127.0.0.1:9528"));
    // 缺省时主端口/主机保持原默认（零迁移）
    assert_eq!(parsed.port, 8080);
    assert_eq!(parsed.host, "127.0.0.1");
}

/// P1 根因回归：启动时配置文件存在但解析失败，**绝不能**被后续 save
/// 覆盖成默认值（否则就是「部署新二进制后 config.toml 被重置」）。
/// 同时原文件要先备份，保证可恢复。
#[tokio::test]
async fn corrupt_config_is_backed_up_and_never_overwritten() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    let original = "[server]\nhost = \"0.0.0.0\"\nport = \"not-a-number\"\n";
    std::fs::write(&path, original).unwrap();

    let manager = super::ConfigManager::new_with(Some(path.clone()), |_| None).await;
    // 内存回落默认（无法得知原意）
    assert_eq!(manager.get().await.server.port, super::default_port());

    // 原文件仍在、内容未变
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        original,
        "损坏配置的原始文件不得被改写"
    );

    // 存在且仅存在一个备份，内容与原文一致
    let backups: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.contains(".broken-"))
        .collect();
    assert_eq!(backups.len(), 1, "应生成一个备份文件: {backups:?}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join(&backups[0])).unwrap(),
        original
    );

    // 两条保存路径都必须拒绝覆盖
    assert!(manager.save().await.is_err(), "损坏配置不得被 save 覆盖");
    assert!(
        manager.update(super::AppConfig::default()).await.is_err(),
        "损坏配置不得被 update 覆盖"
    );
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        original,
        "save/update 失败后原文件仍应保持不变"
    );
}

/// 正常（可解析）配置不受保护闸影响：照常可写盘。
#[tokio::test]
async fn valid_config_is_still_writable() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    std::fs::write(&path, "[server]\nport = 9527\n").unwrap();

    let manager = super::ConfigManager::new_with(Some(path.clone()), |_| None).await;
    assert_eq!(manager.get().await.server.port, 9527);

    manager.update(super::AppConfig::default()).await.unwrap();
    let content = std::fs::read_to_string(&path).unwrap();
    assert!(
        content.contains(&format!("port = {}", super::default_port())),
        "正常配置应可写盘: {content}"
    );
}

/// 模型广场排序设置（`[model_square]` 段）：缺省值逐字同 new-api，且可往返。
#[test]
fn model_square_section_defaults_and_round_trips() {
    let cfg = super::AppConfig::default();
    assert_eq!(cfg.model_square.sort_mode, "manual");
    assert_eq!(cfg.model_square.sort_metric, "tokens");
    assert_eq!(cfg.model_square.sort_days, 7);
    assert!(cfg.model_square.sort_models.is_empty());

    let missing: super::AppConfig = toml::from_str("").unwrap();
    assert_eq!(missing.model_square, cfg.model_square, "缺段 → 默认值");

    let parsed: super::AppConfig = toml::from_str(
        "[model_square]\nsort_mode = \"usage\"\nsort_metric = \"requests\"\nsort_days = 30\nsort_models = [\"a\", \"b\"]\n",
    )
    .unwrap();
    assert_eq!(parsed.model_square.sort_mode, "usage");
    assert_eq!(parsed.model_square.sort_metric, "requests");
    assert_eq!(parsed.model_square.sort_days, 30);
    assert_eq!(parsed.model_square.sort_models, vec!["a", "b"]);
}
