use super::*;
use std::io::Write;

pub(crate) static ACTIVE: AtomicBool = AtomicBool::new(false);
pub(super) const CHILD: &str =
    "app::bootstrap::bridge_gateway_tests::custody_browser::isolated_browser_child";
pub(super) const PRIVATE_INSTALL_PROOF: &str =
    "synthetic-private-install-browser-verified disabled=true registry_rows=0 runtime_authorized=false";

#[test]
#[ignore = "requires installed Chromium and a Linux network namespace containing only lo"]
fn isolated_custody_browser() -> anyhow::Result<()> {
    launch_fixture_child(CHILD, PRIVATE_INSTALL_PROOF, 100)
}

#[tokio::test]
#[ignore = "child of isolated browser fixture"]
async fn isolated_browser_child() -> anyhow::Result<()> {
    run_child(&ACTIVE, "synthetic-custody-browser-passed").await
}

pub(crate) async fn exercise(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    require_disposable_fixture()?;
    // The browser fixture expects an empty source registry that it seeds
    // itself; keep default A2A source seeding from adding sources ahead of it.
    std::env::set_var("AIGX_PLUGIN_CENTER_DEFAULT_SOURCES", "0");
    let home = std::env::current_dir()?.canonicalize()?;
    anyhow::ensure!(state.data_dir.canonicalize()?.starts_with(&home));
    let store = state.alert_store.clone();
    let data = state.data_dir.clone();
    let registry = crate::plugin_package::center::Registry::with_artifacts(store.as_ref(), &data)?;
    assert!(registry.list_sources()?.is_empty());
    assert!(registry.list_installs()?.is_empty());
    crate::plugin_package::center::official_task::browser_fixture::seed(&registry);
    registry.initialize_official_task_private_authority("custody-browser-fixture")?;

    let first_pass = format!("E2e-{}aA!", uuid::Uuid::new_v4().simple());
    let second_pass = format!("E2e-{}aA!", uuid::Uuid::new_v4().simple());
    let ordinary_pass = format!("E2e-{}aA!", uuid::Uuid::new_v4().simple());
    state.user_store.create(
        "custody-admin@example.test",
        &first_pass,
        crate::user::Role::Admin,
        0,
    )?;
    state.user_store.create(
        "custody-reviewer@example.test",
        &second_pass,
        crate::user::Role::Admin,
        0,
    )?;
    state.user_store.create(
        "custody-ordinary@example.test",
        &ordinary_pass,
        crate::user::Role::User,
        0,
    )?;
    // The child deliberately starts from its isolated HOME, so the normal router
    // cannot discover the checkout assets next to the hashed test executable.
    let static_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("static");
    anyhow::ensure!(static_dir.join("index.html").is_file());
    std::os::unix::fs::symlink(static_dir, home.join("static"))?;
    let app = build_router(state, config);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let serve = tokio::spawn(async move { axum::serve(listener, app).await });
    let driver = tokio::task::spawn_blocking(move || {
        let executable = std::path::PathBuf::from(
            std::env::var_os("AIGX_CUSTODY_BROWSER_NODE")
                .ok_or_else(|| anyhow::anyhow!("missing browser runner Node executable"))?,
        );
        anyhow::ensure!(executable.is_absolute());
        let mut child = Command::new(executable)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/frontend/e2e/custody-real-router.ts"
            ))
            .arg(base)
            .stdin(Stdio::piped())
            .spawn()?;
        let sent = (|| -> anyhow::Result<()> {
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| anyhow::anyhow!("missing child stdin"))?;
            serde_json::to_writer(
                &mut stdin,
                &json!({
                    "firstPass": first_pass, "secondPass": second_pass, "ordinaryPass": ordinary_pass
                }),
            )?;
            stdin.flush()?;
            Ok(())
        })();
        if sent.is_err() {
            let _ = child.kill();
        }
        let status = child.wait()?;
        sent?;
        anyhow::ensure!(status.success(), "admin browser fixture failed");
        Ok::<_, anyhow::Error>(())
    })
    .await?;
    serve.abort();
    driver?;
    assert!(registry.list_installs()?.is_empty());
    let (stage, approval) = store
        .with_sqlite(|db| -> anyhow::Result<(i64, i64)> {
            Ok((
                db.query_row(
                    "SELECT count(*) FROM plugin_official_task_custody_v1",
                    [],
                    |r| r.get(0),
                )?,
                db.query_row(
                    "SELECT count(*) FROM plugin_official_task_approval_v1",
                    [],
                    |r| r.get(0),
                )?,
            ))
        })
        .ok_or_else(|| anyhow::anyhow!("missing fixture SQLite database"))??;
    assert_eq!((stage, approval), (1, 1));
    let evidence = store
        .with_sqlite(|db| -> anyhow::Result<(i64, i64, i64, i64)> {
            Ok(db.query_row(
                "SELECT (SELECT COUNT(*) FROM plugin_official_task_private_install_v1),
                        (SELECT COUNT(*) FROM plugin_official_task_private_install_audit_v1),
                        (SELECT COUNT(*) FROM plugin_official_task_receipt_revocation_v1),
                        (SELECT COUNT(*) FROM plugin_official_task_private_install_v1
                         WHERE revision=1 AND scope='private_custody'
                         AND enabled=0 AND runtime_authorized=0)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?)
        })
        .ok_or_else(|| anyhow::anyhow!("missing fixture SQLite database"))??;
    assert_eq!(evidence, (1, 1, 1, 1));
    println!("{PRIVATE_INSTALL_PROOF}");
    Ok(())
}
