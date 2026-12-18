use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use sea_orm::sqlx::postgres::{PgConnectOptions, PgPoolOptions, PgSslMode};
use tokio::sync::Notify;

use super::*;

async fn read_outcome(pool: &PgPool, slot: Slot<'_>) -> Option<String> {
    sqlx::query_scalar(
        "SELECT outcome FROM aigx_plugin_checkin.slots
         WHERE tenant=$1 AND account=$2 AND task=$3 AND due=$4",
    )
    .bind(slot.tenant)
    .bind(slot.account)
    .bind(slot.task)
    .bind(slot.due_utc_ms)
    .fetch_optional(pool)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "start isolated PostgreSQL via tools/verify_plugin_slot_postgres.py --run-rust"]
async fn postgres_dispatch() {
    const MINUTE_MS: i64 = 60_000;
    let socket = std::env::var("AIGX_SLOT_TEST_SOCKET").unwrap();
    let token = socket
        .strip_prefix("/tmp/aigx-pg-slot-")
        .and_then(|path| path.strip_suffix("/sock"))
        .unwrap();
    assert_eq!(token.len(), 8);
    assert!(token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_'));
    let username = std::env::var("AIGX_SLOT_TEST_USER").unwrap();
    let options = PgConnectOptions::new()
        .socket(&socket)
        .username(&username)
        .database("aigx_slot_rust_fixture")
        .ssl_mode(PgSslMode::Disable);
    let pool_a = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.clone())
        .await
        .unwrap();
    let pool_b = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await
        .unwrap();
    let (worker_a, worker_b) = tokio::join!(
        CheckinSlots::initialize(pool_a.clone()),
        CheckinSlots::initialize(pool_b.clone()),
    );
    let worker_a = Arc::new(worker_a.unwrap());
    let worker_b = worker_b.unwrap();
    let due = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let now: i64 = sqlx::query_scalar(
                "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint * 1000",
            )
            .fetch_one(&pool_b)
            .await
            .unwrap();
            let elapsed = now % MINUTE_MS;
            if elapsed <= 20_000 {
                break now - elapsed;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .unwrap();
    let slot = Slot {
        tenant: "tenant-a",
        account: "account-a",
        task: "checkin",
        revision: 1,
        account_generation: 1,
        package_digest: &[17; 32],
        due_utc_ms: due,
    };
    assert!(worker_a.set_schedule(slot, true, None).await.unwrap());

    let calls = AtomicUsize::new(0);
    let call_counter = &calls;
    let observer = &pool_b;
    let mock_upstream = |claimed| async move {
        call_counter.fetch_add(1, Ordering::SeqCst);
        // An independent pool must see the durable guard before the first effect.
        assert_eq!(
            read_outcome(observer, claimed).await.as_deref(),
            Some("indeterminate")
        );
        UpstreamResult::Confirmed
    };
    let (a, b) = tokio::join!(
        worker_a.dispatch(slot, mock_upstream),
        worker_b.dispatch(slot, mock_upstream),
    );
    let outcomes = [a.unwrap(), b.unwrap()];
    assert!(outcomes.contains(&Dispatch::Recorded(UpstreamResult::Confirmed)));
    assert!(outcomes.contains(&Dispatch::AlreadyClaimed));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        read_outcome(&pool_b, slot).await.as_deref(),
        Some("confirmed")
    );

    let fenced = Slot {
        account: "switched-account",
        ..slot
    };
    let changed = Slot {
        revision: 2,
        account_generation: 2,
        package_digest: &[18; 32],
        ..fenced
    };
    assert!(worker_a.set_schedule(fenced, true, None).await.unwrap());
    assert_eq!(
        worker_a
            .dispatch(fenced, |_| async {
                assert!(worker_b
                    .set_schedule(changed, false, Some(fenced.revision))
                    .await
                    .unwrap());
                UpstreamResult::Rejected
            })
            .await
            .unwrap(),
        Dispatch::StaleCompletion
    );
    assert_eq!(
        read_outcome(&pool_b, fenced).await.as_deref(),
        Some("indeterminate")
    );
    let restored = Slot {
        revision: 3,
        ..changed
    };
    assert!(!worker_b
        .set_schedule(restored, true, Some(fenced.revision))
        .await
        .unwrap());
    assert!(!worker_b.set_schedule(restored, true, None).await.unwrap());
    assert_eq!(
        worker_b
            .dispatch(changed, |_| async { panic!("revoked schedule dispatched") })
            .await
            .unwrap(),
        Dispatch::Ineligible
    );
    assert!(worker_b
        .set_schedule(restored, true, Some(changed.revision))
        .await
        .unwrap());
    assert_eq!(
        worker_a
            .dispatch(restored, |_| async { panic!("restored slot replayed") })
            .await
            .unwrap(),
        Dispatch::AlreadyClaimed
    );
    assert_eq!(
        read_outcome(&pool_b, restored).await.as_deref(),
        Some("indeterminate")
    );

    // Drive the handoff phases independently to deterministically order two pools.
    let reserved = Slot {
        account: "revoked-before-start",
        ..slot
    };
    let revoked = Slot {
        revision: 2,
        account_generation: 2,
        package_digest: &[18; 32],
        ..reserved
    };
    let reenabled = Slot {
        revision: 3,
        ..revoked
    };
    assert!(worker_a.set_schedule(reserved, true, None).await.unwrap());
    assert_eq!(
        worker_a.claim(reserved, "owner-a").await.unwrap(),
        "admitted"
    );
    assert!(!worker_b
        .authorize_start(reserved, "wrong-owner")
        .await
        .unwrap());
    assert!(!worker_b
        .complete(reserved, "owner-a", "confirmed")
        .await
        .unwrap());
    assert!(worker_b
        .set_schedule(revoked, false, Some(reserved.revision))
        .await
        .unwrap());
    assert!(!worker_a.authorize_start(reserved, "owner-a").await.unwrap());
    assert!(worker_b
        .set_schedule(reenabled, true, Some(revoked.revision))
        .await
        .unwrap());
    assert!(!worker_a.authorize_start(reserved, "owner-a").await.unwrap());
    assert!(!worker_a
        .authorize_start(reenabled, "owner-a")
        .await
        .unwrap());
    assert_eq!(
        worker_b
            .dispatch(reenabled, |_| async {
                panic!("spent reservation replayed")
            })
            .await
            .unwrap(),
        Dispatch::AlreadyClaimed,
    );
    assert_eq!(
        read_outcome(&pool_b, reserved).await.as_deref(),
        Some("indeterminate")
    );

    let started = Slot {
        account: "revoked-after-start",
        ..slot
    };
    assert!(worker_a.set_schedule(started, true, None).await.unwrap());
    assert_eq!(
        worker_a.claim(started, "owner-a").await.unwrap(),
        "admitted"
    );
    assert!(worker_a.authorize_start(started, "owner-a").await.unwrap());
    assert!(!worker_b.authorize_start(started, "owner-a").await.unwrap());
    assert!(worker_b
        .set_schedule(
            Slot {
                revision: 2,
                ..started
            },
            false,
            Some(started.revision),
        )
        .await
        .unwrap());
    assert!(!worker_a
        .complete(started, "owner-a", "confirmed")
        .await
        .unwrap());
    assert_eq!(
        read_outcome(&pool_b, started).await.as_deref(),
        Some("indeterminate")
    );

    let abandoned = Slot {
        account: "abandoned-account",
        ..slot
    };
    let dispatched = Arc::new(Notify::new());
    assert!(worker_a.set_schedule(abandoned, true, None).await.unwrap());
    let task = tokio::spawn({
        let worker = worker_a.clone();
        let dispatched = dispatched.clone();
        async move {
            worker
                .dispatch(abandoned, |_| async {
                    dispatched.notify_one();
                    std::future::pending::<UpstreamResult>().await
                })
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(5), dispatched.notified())
        .await
        .unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(
        worker_b
            .dispatch(abandoned, |_| async {
                panic!("abandoned slot dispatched again")
            })
            .await
            .unwrap(),
        Dispatch::AlreadyClaimed
    );
    assert_eq!(
        read_outcome(&pool_b, abandoned).await.as_deref(),
        Some("indeterminate")
    );

    let uncertain = Slot {
        account: "indeterminate-account",
        ..slot
    };
    assert!(worker_a.set_schedule(uncertain, true, None).await.unwrap());
    assert_eq!(
        worker_a
            .dispatch(uncertain, |_| async { UpstreamResult::Indeterminate })
            .await
            .unwrap(),
        Dispatch::Indeterminate
    );
    assert_eq!(
        worker_b
            .dispatch(uncertain, |_| async {
                panic!("indeterminate slot replayed")
            })
            .await
            .unwrap(),
        Dispatch::AlreadyClaimed
    );

    let rejected = Slot {
        account: "rejected-account",
        ..slot
    };
    assert!(worker_a.set_schedule(rejected, true, None).await.unwrap());
    assert_eq!(
        worker_a
            .dispatch(rejected, |_| async { UpstreamResult::Rejected })
            .await
            .unwrap(),
        Dispatch::Recorded(UpstreamResult::Rejected)
    );
    assert_eq!(
        read_outcome(&pool_b, rejected).await.as_deref(),
        Some("rejected")
    );

    // Observing the exact attempt on another backend cannot claim or replay it.
    assert_eq!(
        worker_b.status(slot).await.unwrap(),
        Some(SlotStatus::Confirmed)
    );
    assert_eq!(
        worker_b.status(reserved).await.unwrap(),
        Some(SlotStatus::NoStartRecorded)
    );
    assert_eq!(
        worker_b.status(started).await.unwrap(),
        Some(SlotStatus::StartedUnconfirmed)
    );
    assert_eq!(
        worker_b.status(rejected).await.unwrap(),
        Some(SlotStatus::Rejected)
    );
    for mismatch in [
        Slot {
            tenant: "other-tenant",
            ..slot
        },
        Slot {
            account: "other-account",
            ..slot
        },
        Slot {
            task: "other-task",
            ..slot
        },
        Slot {
            due_utc_ms: due + MINUTE_MS,
            ..slot
        },
        Slot {
            revision: 2,
            ..slot
        },
        Slot {
            account_generation: 2,
            ..slot
        },
        Slot {
            package_digest: &[99; 32],
            ..slot
        },
    ] {
        assert_eq!(worker_b.status(mismatch).await.unwrap(), None);
    }

    let unavailable = Slot {
        account: "storage-unavailable",
        ..slot
    };
    assert!(worker_a
        .set_schedule(unavailable, true, None)
        .await
        .unwrap());
    assert_eq!(worker_b.status(unavailable).await.unwrap(), None);
    pool_b.close().await;
    assert!(worker_b.status(unavailable).await.is_err());
    assert!(matches!(
        worker_b
            .dispatch(unavailable, |_| async {
                panic!("dispatched without authority")
            })
            .await,
        Err(DispatchError::Admission(_))
    ));
    assert_eq!(read_outcome(&pool_a, unavailable).await, None);
}
