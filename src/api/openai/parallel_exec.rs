//! 路由并发多路发车执行器（#28；对照 Agent2API v3.7.4
//! `core/upstream/parallel_loop.rs` / `parallel_exec.rs`）。
//!
//! 职责边界：
//!  - **纯规划**（[`plan_launch_order`]）：按 `spread_mode` 把候选排成发车顺序
//!    （`queue_order` 原序；`prefer_cross_provider` 每轮每提供商取一个；`cross_provider_only`
//!    只保留每个提供商的首个候选）；
//!  - **竞速驱动**（[`race_first_ok`]）：按 `trigger_mode` 启动窗口（`immediate`
//!    同时发 `concurrency` 路；`hedged` 先发 1 路，超过 `hedge_delay_ms` 仍未拿到
//!    首个有效输出才补发其余路），任一路先返回 `Ok` 即胜出，其余分支的 future
//!    被 drop（底层 HTTP 流随 drop 取消，不记失败、不记账）；失败路按
//!    `refill_attempts` 补位并由调用方记录失败，总发车数上限 =
//!    `concurrency + refill_attempts`。
//!
//! 计费/落库由调用方（chat.rs 的既有成功路径）对**胜者**执行一次；本模块
//! 不触碰计费。首个有效输出的判定由调用方传入的分支 future 内完成
//! （`guard_chat_prelude`：等到 `ChatChunk::starts_response()`，心跳/元数据帧
//! 不算成功）。

use std::time::Duration;

use futures::stream::{FuturesUnordered, StreamExt};

use crate::parallel_policy::{EffectiveParallel, SpreadMode, TriggerMode};

/// 按分布策略给出候选的发车顺序（返回的是 `providers` 的下标排列）。
///
/// 各策略都不增删候选（`cross_provider_only` 只保留每提供商首个），
/// 是否在窗口内另行由 `concurrency` 截断。
pub(crate) fn plan_launch_order(providers: &[Option<&str>], spread: SpreadMode) -> Vec<usize> {
    match spread {
        SpreadMode::QueueOrder => (0..providers.len()).collect(),
        SpreadMode::PreferCrossProvider => {
            // 每轮遍历：本轮尚未出现的提供商取其首个未入选候选；循环到无可取。
            let mut picked = vec![false; providers.len()];
            let mut out = Vec::with_capacity(providers.len());
            loop {
                let mut round_seen: std::collections::HashSet<&str> =
                    std::collections::HashSet::new();
                let mut progressed = false;
                for (i, provider) in providers.iter().enumerate() {
                    if picked[i] {
                        continue;
                    }
                    let key: &str = (*provider).unwrap_or("");
                    if round_seen.insert(key) {
                        picked[i] = true;
                        out.push(i);
                        progressed = true;
                    }
                }
                if !progressed {
                    break;
                }
            }
            out
        }
        SpreadMode::CrossProviderOnly => {
            let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
            let mut out = Vec::new();
            for (i, provider) in providers.iter().enumerate() {
                if seen.insert((*provider).unwrap_or("")) {
                    out.push(i);
                }
            }
            out
        }
    }
}

/// 一路分支的真实失败（取消不计）。
#[derive(Debug)]
pub(crate) struct RaceFailure<E> {
    pub index: usize,
    pub error: E,
}

/// 竞速结果：`Won` 带胜者与（胜出前的）失败分支；`AllFailed` 时调用方按
/// 既有顺序 failover 兜底。
pub(crate) enum RaceOutcome<T, E> {
    Won {
        index: usize,
        value: T,
        failures: Vec<RaceFailure<E>>,
    },
    AllFailed {
        failures: Vec<RaceFailure<E>>,
    },
}

/// 首个 `Ok` 胜出；其余 in-flight future 在此函数返回时被 drop（取消）。
///
/// `order` 是 [`plan_launch_order`] 的结果；`launch(index, delay_ms)` 返回
/// 该候选的分支 future（`delay_ms` 是补位间隔，>0 时分支应在发请求前等待）。
/// 闭包内不得 panic；调用方负责对失败分支记录渠道失败。
pub(crate) async fn race_first_ok<T, E, F, Fut>(
    order: &[usize],
    eff: &EffectiveParallel,
    launch: F,
) -> RaceOutcome<T, E>
where
    F: Fn(usize, u64) -> Fut,
    Fut: std::future::Future<Output = (usize, Result<T, E>)>,
{
    if order.is_empty() {
        return RaceOutcome::AllFailed {
            failures: Vec::new(),
        };
    }
    let concurrency = eff.concurrency.max(1);
    let max_launches = order
        .len()
        .min(concurrency.saturating_add(eff.refill_attempts));
    let mut next_pos = 0usize;
    let mut failures: Vec<RaceFailure<E>> = Vec::new();
    let mut in_flight = FuturesUnordered::new();

    let initial = match eff.trigger_mode {
        TriggerMode::Immediate => concurrency.min(max_launches),
        TriggerMode::Hedged => 1,
    };
    while next_pos < initial {
        let index = order[next_pos];
        next_pos += 1;
        in_flight.push(launch(index, 0));
    }
    let mut hedge_active = matches!(eff.trigger_mode, TriggerMode::Hedged)
        && next_pos < max_launches
        && (max_launches > 1);
    let hedge_deadline =
        tokio::time::Instant::now() + Duration::from_millis(eff.hedge_delay_ms.max(1));

    loop {
        if in_flight.is_empty() {
            if next_pos < max_launches {
                let index = order[next_pos];
                next_pos += 1;
                in_flight.push(launch(index, eff.refill_interval_ms));
                continue;
            }
            return RaceOutcome::AllFailed { failures };
        }
        tokio::select! {
            Some((index, result)) = in_flight.next() => {
                match result {
                    Ok(value) => {
                        // 其余分支随 in_flight drop 取消（不记失败）。
                        return RaceOutcome::Won { index, value, failures };
                    }
                    Err(error) => {
                        failures.push(RaceFailure { index, error });
                        if next_pos < max_launches {
                            let next_index = order[next_pos];
                            next_pos += 1;
                            in_flight.push(launch(next_index, eff.refill_interval_ms));
                        }
                    }
                }
            }
            _ = tokio::time::sleep_until(hedge_deadline), if hedge_active => {
                hedge_active = false;
                while next_pos < max_launches && in_flight.len() < concurrency {
                    let next_index = order[next_pos];
                    next_pos += 1;
                    in_flight.push(launch(next_index, 0));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn eff(
        concurrency: usize,
        refill: usize,
        trigger: TriggerMode,
        hedge_ms: u64,
    ) -> EffectiveParallel {
        EffectiveParallel {
            target_key: "model:demo".to_string(),
            concurrency,
            refill_attempts: refill,
            refill_interval_ms: 0,
            spread_mode: SpreadMode::QueueOrder,
            trigger_mode: trigger,
            hedge_delay_ms: hedge_ms,
            bypass_when_sticky_hit: true,
        }
    }

    #[test]
    fn queue_order_is_identity() {
        let providers = [Some("a"), Some("a"), Some("b")];
        assert_eq!(
            plan_launch_order(&providers, SpreadMode::QueueOrder),
            vec![0, 1, 2]
        );
    }

    #[test]
    fn prefer_cross_provider_interleaves_then_fills() {
        let providers = [Some("a"), Some("a"), Some("b"), Some("c"), Some("b")];
        assert_eq!(
            plan_launch_order(&providers, SpreadMode::PreferCrossProvider),
            vec![0, 2, 3, 1, 4]
        );
    }

    #[test]
    fn cross_provider_only_keeps_first_per_provider() {
        let providers = [Some("a"), Some("a"), Some("b"), Some("a"), Some("c")];
        assert_eq!(
            plan_launch_order(&providers, SpreadMode::CrossProviderOnly),
            vec![0, 2, 4]
        );
    }

    #[tokio::test]
    async fn immediate_first_ok_wins_and_losers_are_cancelled() {
        let cancelled = Arc::new(AtomicUsize::new(0));
        struct OnDrop(Arc<AtomicUsize>);
        impl Drop for OnDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        let outcome: RaceOutcome<&'static str, &'static str> = race_first_ok(
            &[0, 1, 2],
            &eff(2, 4, TriggerMode::Immediate, 1000),
            |index, _delay| {
                let cancelled = Arc::clone(&cancelled);
                async move {
                    let _guard = (index != 1).then(|| OnDrop(cancelled));
                    if index == 1 {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        (index, Ok("winner-1"))
                    } else {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        (index, Ok("slow"))
                    }
                }
            },
        )
        .await;
        match outcome {
            RaceOutcome::Won { index, value, .. } => {
                assert_eq!(index, 1);
                assert_eq!(value, "winner-1");
            }
            RaceOutcome::AllFailed { .. } => panic!("expected a winner"),
        }
        // 另一条 in-flight 分支（index 0）被 drop（取消）；晚到的慢分支没有成为胜者
        assert_eq!(
            cancelled.load(Ordering::SeqCst),
            1,
            "loser branch must be dropped when winner returns"
        );
    }

    #[tokio::test]
    async fn failure_records_and_refills_within_budget() {
        let launches = Arc::new(AtomicUsize::new(0));
        let order = [0, 1, 2, 3, 4, 5];
        let outcome: RaceOutcome<usize, &'static str> = race_first_ok(
            &order,
            &eff(2, 2, TriggerMode::Immediate, 1000),
            |index, _delay| {
                let launches = Arc::clone(&launches);
                async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    if index < 3 {
                        (index, Err("upstream-5xx"))
                    } else {
                        (index, Ok(index))
                    }
                }
            },
        )
        .await;
        match outcome {
            RaceOutcome::Won {
                index, failures, ..
            } => {
                assert_eq!(index, 3);
                assert_eq!(failures.len(), 3);
                assert_eq!(
                    launches.load(Ordering::SeqCst),
                    4,
                    "1 in-flight + 3 refills capped by concurrency+refill"
                );
            }
            RaceOutcome::AllFailed { .. } => panic!("expected winner after refills"),
        }
    }

    #[tokio::test]
    async fn all_failed_respects_launch_budget() {
        let launches = Arc::new(AtomicUsize::new(0));
        let order = [0, 1, 2, 3, 4, 5, 6, 7];
        let outcome: RaceOutcome<(), &'static str> = race_first_ok(
            &order,
            &eff(2, 1, TriggerMode::Immediate, 1000),
            |index, _delay| {
                let launches = Arc::clone(&launches);
                async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    (index, Err("down"))
                }
            },
        )
        .await;
        assert!(matches!(outcome, RaceOutcome::AllFailed { .. }));
        // concurrency(2) + refill_attempts(1) = 最多发 3 路
        assert_eq!(launches.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn hedged_waits_before_expanding_window() {
        let launches = Arc::new(AtomicUsize::new(0));
        let outcome: RaceOutcome<usize, &'static str> = race_first_ok(
            &[0, 1, 2],
            &eff(3, 0, TriggerMode::Hedged, 40),
            |index, _delay| {
                let launches = Arc::clone(&launches);
                async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    if index == 0 {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                        (index, Ok(index))
                    } else {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        (index, Ok(index))
                    }
                }
            },
        )
        .await;
        assert!(matches!(outcome, RaceOutcome::Won { index: 0, .. }));
        assert_eq!(
            launches.load(Ordering::SeqCst),
            1,
            "hedged first branch succeeded before hedge delay → no extra launch"
        );
    }

    /// #37 跨来源（普通渠道 + A2A/插件账号）同别名竞速：插件来源先出首包，
    /// 普通渠道分支被取消，只产生一个胜者结果（计费只对胜者发生）。
    #[tokio::test]
    async fn mixed_sources_first_valid_wins_once_and_cancels_other() {
        struct OnDrop(Arc<AtomicUsize>);
        impl Drop for OnDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        let launches = Arc::new(AtomicUsize::new(0));
        let cancelled = Arc::new(AtomicUsize::new(0));
        let outcome: RaceOutcome<(&'static str, usize), &'static str> = race_first_ok(
            &[0, 1],
            &eff(2, 2, TriggerMode::Immediate, 1000),
            |index, _delay| {
                let launches = Arc::clone(&launches);
                let cancelled = Arc::clone(&cancelled);
                async move {
                    // 只给败者（普通渠道 index 0）挂守卫：胜者正常返回不计数，
                    // 断言才有区分力（未取消时 cancelled 保持 0）。
                    let _guard = (index == 0).then(|| OnDrop(cancelled));
                    launches.fetch_add(1, Ordering::SeqCst);
                    if index == 1 {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        (index, Ok(("plugin_account", index)))
                    } else {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        (index, Ok(("channel", index)))
                    }
                }
            },
        )
        .await;
        match outcome {
            RaceOutcome::Won { index, value, .. } => {
                assert_eq!(index, 1);
                assert_eq!(value, ("plugin_account", 1));
            }
            RaceOutcome::AllFailed { .. } => panic!("expected plugin source to win"),
        }
        assert_eq!(launches.load(Ordering::SeqCst), 2);
        // 败者（普通渠道分支）的 future 在胜者返回时被 drop → 取消（不记失败）。
        assert_eq!(
            cancelled.load(Ordering::SeqCst),
            1,
            "losing channel branch must be dropped/cancelled when plugin source wins"
        );
    }

    /// #37 跨来源回退：插件来源真实失败（非取消）后按补位预算改走普通渠道并胜出，
    /// 失败分支被记录、胜者唯一。
    #[tokio::test]
    async fn mixed_sources_failed_plugin_falls_back_to_channel() {
        let outcome: RaceOutcome<&'static str, &'static str> = race_first_ok(
            &[0, 1],
            &eff(1, 1, TriggerMode::Immediate, 1000),
            |index, _delay| async move {
                if index == 0 {
                    (index, Err("plugin_unavailable"))
                } else {
                    (index, Ok("channel"))
                }
            },
        )
        .await;
        match outcome {
            RaceOutcome::Won {
                index,
                value,
                failures,
            } => {
                assert_eq!(index, 1);
                assert_eq!(value, "channel");
                assert_eq!(failures.len(), 1);
                assert_eq!(failures[0].index, 0);
            }
            RaceOutcome::AllFailed { .. } => panic!("expected channel fallback"),
        }
    }

    #[tokio::test]
    async fn hedged_expands_when_first_is_slow() {
        let launches = Arc::new(AtomicUsize::new(0));
        let outcome: RaceOutcome<usize, &'static str> = race_first_ok(
            &[0, 1, 2],
            &eff(3, 0, TriggerMode::Hedged, 20),
            |index, _delay| {
                let launches = Arc::clone(&launches);
                async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    if index == 0 {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        (index, Ok(index))
                    } else {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        (index, Ok(index))
                    }
                }
            },
        )
        .await;
        match outcome {
            RaceOutcome::Won { index, .. } => assert_ne!(index, 0, "hedged branch wins"),
            RaceOutcome::AllFailed { .. } => panic!("expected winner"),
        }
        assert!(
            launches.load(Ordering::SeqCst) >= 2,
            "hedge should launch backup"
        );
    }
}
