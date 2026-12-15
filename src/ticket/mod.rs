//! 工单系统 — 用户提交问题、管理员回复/关闭。
//!
//! 参照 v2board 的工单语义：
//! - 用户只能看/回复自己的工单，关闭后不可回复。
//! - 回复顺序约束：连续两条来自同一方会拒绝（等对方回复）。
//! - `reply_status` 0 = 待客服回复（最后一条来自用户，或用户申请了人工），1 = 待用户回复。
//! - 管理员回复会重新打开已关闭工单（status 归 0）。
//!
//! FileStore KV：`ticket:{id}` 存工单及新工单的初始消息；`ticket_msg:{id}` 存旧格式或后续消息。

use anyhow::Result;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use crate::storage::FileStore;

pub(crate) mod automation;
pub(crate) mod model;
pub mod triage;

/// 工单状态：0 = 待处理（打开），1 = 已关闭
pub const STATUS_OPEN: i32 = 0;
pub const STATUS_CLOSED: i32 = 1;

/// 回复状态：0 = 待客服回复，1 = 待用户回复
pub const REPLY_WAIT_ADMIN: i32 = 0;
pub const REPLY_WAIT_USER: i32 = 1;

/// 工单记录
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ticket {
    pub id: String,
    pub user_id: String,
    pub subject: String,
    /// 优先级：0 低 / 1 中 / 2 高
    #[serde(default)]
    pub level: i32,
    /// 0 = 打开，1 = 已关闭
    #[serde(default = "default_status")]
    pub status: i32,
    /// 0 = 待客服回复，1 = 待用户回复
    #[serde(default)]
    pub reply_status: i32,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub hidden_by_owner: bool,
    #[serde(default)]
    pub hidden_by_admin: bool,
    #[serde(default)]
    pub human_requested_at: Option<i64>,
    #[serde(default)]
    pub support_outcome: Option<SupportOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) automation: Option<automation::Automation>,
    #[serde(default)]
    pub(crate) closed_by_customer_after_ai: bool,
    /// Initial messages are committed with new tickets as a single KV record.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) initial_messages: Vec<TicketMessage>,
}

fn default_status() -> i32 {
    STATUS_OPEN
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketMessageOrigin {
    Customer,
    HumanSupport,
    OperatorTool,
    AutomatedSupport,
    AiSupport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SupportOutcome {
    HumanRequired,
    AwaitingUserConfirmation,
}

/// 工单消息
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketMessage {
    pub id: String,
    pub ticket_id: String,
    pub user_id: String,
    pub message: String,
    #[serde(default)]
    pub origin: Option<TicketMessageOrigin>,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Debug)]
pub enum HideTicketError {
    NotFound,
    NotClosed,
    Storage(anyhow::Error),
}

#[derive(Debug)]
pub enum RequestHumanError {
    NotFound,
    NotOpen,
    Storage(anyhow::Error),
}

pub struct TicketStore {
    store: Arc<FileStore>,
    by_id: RwLock<HashMap<String, Ticket>>,
    /// ticket_id -> 消息（按创建时间升序）
    messages: RwLock<HashMap<String, Vec<TicketMessage>>>,
}

impl TicketStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            by_id: RwLock::new(HashMap::new()),
            messages: RwLock::new(HashMap::new()),
        };
        let _ = s.load();
        s
    }

    pub fn load(&self) -> Result<()> {
        let mut by_id = self.by_id.write();
        let mut messages = self.messages.write();
        by_id.clear();
        messages.clear();
        for key in self.store.list("ticket:")? {
            if let Some(mut t) = self.store.get::<Ticket>(&key)? {
                // Repair the view of older handoffs without scanning or rewriting their
                // persisted messages. Open tickets with a marker still await an agent.
                if t.status == STATUS_OPEN && t.human_requested_at.is_some() {
                    t.reply_status = REPLY_WAIT_ADMIN;
                }
                by_id.insert(t.id.clone(), t);
            }
        }
        for key in self.store.list("ticket_msg:")? {
            if let Some(m) = self.store.get::<TicketMessage>(&key)? {
                messages.entry(m.ticket_id.clone()).or_default().push(m);
            }
        }
        for list in messages.values_mut() {
            list.sort_by_key(|m| (m.created_at, m.id.clone()));
        }
        for ticket in by_id.values().filter(|t| !t.initial_messages.is_empty()) {
            let thread = messages.entry(ticket.id.clone()).or_default();
            drop(thread.splice(..0, ticket.initial_messages.iter().cloned()));
        }
        Ok(())
    }

    fn persist_ticket(&self, t: &Ticket) -> Result<()> {
        self.store.put(&format!("ticket:{}", t.id), t)
    }

    fn persist_message(&self, m: &TicketMessage) -> Result<()> {
        self.store.put(&format!("ticket_msg:{}", m.id), m)
    }

    /// Atomically create a ticket and its initial message(s). No background sends.
    pub fn create(
        &self,
        user_id: &str,
        subject: &str,
        level: i32,
        message: &str,
    ) -> Result<Ticket> {
        let now = chrono::Utc::now().timestamp();
        let mut ticket = Ticket {
            id: uuid::Uuid::new_v4().to_string(),
            user_id: user_id.to_string(),
            subject: subject.to_string(),
            level,
            status: STATUS_OPEN,
            reply_status: REPLY_WAIT_ADMIN,
            created_at: now,
            updated_at: now,
            hidden_by_owner: false,
            hidden_by_admin: false,
            human_requested_at: None,
            support_outcome: None,
            automation: None,
            closed_by_customer_after_ai: false,
            initial_messages: Vec::new(),
        };
        let msg = TicketMessage {
            id: uuid::Uuid::new_v4().to_string(),
            ticket_id: ticket.id.clone(),
            user_id: user_id.to_string(),
            message: message.to_string(),
            origin: Some(TicketMessageOrigin::Customer),
            created_at: now,
        };
        ticket.automation = Some(automation::Automation::queued(&msg, 0));
        ticket.initial_messages.push(msg);
        ticket.support_outcome = Some(SupportOutcome::HumanRequired);
        if let Some(policy) = triage::refund_policy(subject, message) {
            ticket.automation = None;
            ticket.initial_messages.push(TicketMessage {
                id: uuid::Uuid::new_v4().to_string(),
                ticket_id: ticket.id.clone(),
                user_id: "system:support".into(),
                message: policy.into(),
                origin: Some(TicketMessageOrigin::AutomatedSupport),
                created_at: now,
            });
            ticket.reply_status = REPLY_WAIT_USER;
            ticket.support_outcome = Some(SupportOutcome::AwaitingUserConfirmation);
        }
        self.persist_ticket(&ticket)?;
        self.insert_created(&ticket);
        Ok(ticket)
    }

    fn insert_created(&self, ticket: &Ticket) {
        let mut tickets = self.by_id.write();
        let mut messages = self.messages.write();
        messages.insert(ticket.id.clone(), ticket.initial_messages.clone());
        tickets.insert(ticket.id.clone(), ticket.clone());
    }

    pub fn get(&self, id: &str) -> Option<Ticket> {
        self.by_id.read().get(id).cloned()
    }

    /// 用户工单列表（按 updated_at 倒序）
    pub fn list_by_user(&self, user_id: &str) -> Vec<Ticket> {
        let mut list: Vec<Ticket> = self
            .by_id
            .read()
            .values()
            .filter(|t| t.user_id == user_id && !t.hidden_by_owner)
            .cloned()
            .collect();
        list.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
        list
    }

    /// 管理员默认列表（不含已从管理列表移除的工单，按 updated_at 倒序）
    pub fn list_all(&self) -> Vec<Ticket> {
        let mut list: Vec<Ticket> = self
            .by_id
            .read()
            .values()
            .filter(|t| !t.hidden_by_admin)
            .cloned()
            .collect();
        list.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
        list
    }

    /// Hide a closed ticket from the caller's list without deleting its history.
    /// Check ownership and closure under the same lock as reply/reopen/close.
    pub fn hide_closed(
        &self,
        ticket_id: &str,
        owner: Option<&str>,
    ) -> std::result::Result<bool, HideTicketError> {
        let mut tickets = self.by_id.write();
        let ticket = tickets
            .get_mut(ticket_id)
            .ok_or(HideTicketError::NotFound)?;
        if owner.is_some_and(|owner| owner != ticket.user_id) {
            return Err(HideTicketError::NotFound);
        }
        if ticket.status != STATUS_CLOSED {
            return Err(HideTicketError::NotClosed);
        }
        let mut next = ticket.clone();
        let hidden = if owner.is_some() {
            &mut next.hidden_by_owner
        } else {
            &mut next.hidden_by_admin
        };
        if *hidden {
            return Ok(false);
        }
        *hidden = true;
        self.persist_ticket(&next)
            .map_err(HideTicketError::Storage)?;
        *ticket = next;
        Ok(true)
    }

    pub fn request_human(
        &self,
        ticket_id: &str,
        owner_id: &str,
    ) -> std::result::Result<i64, RequestHumanError> {
        let mut tickets = self.by_id.write();
        let ticket = tickets
            .get_mut(ticket_id)
            .ok_or(RequestHumanError::NotFound)?;
        if ticket.user_id != owner_id {
            return Err(RequestHumanError::NotFound);
        }
        if ticket.status != STATUS_OPEN {
            return Err(RequestHumanError::NotOpen);
        }
        if let Some(timestamp) = ticket.human_requested_at {
            return Ok(timestamp);
        }
        let now = chrono::Utc::now().timestamp();
        let mut next = ticket.clone();
        next.human_requested_at = Some(now);
        if let Some(job) = &mut next.automation {
            job.stop(Some(automation::Review::HumanRequested));
        }
        next.reply_status = REPLY_WAIT_ADMIN;
        next.support_outcome = Some(SupportOutcome::HumanRequired);
        next.updated_at = now;
        self.persist_ticket(&next)
            .map_err(RequestHumanError::Storage)?;
        *ticket = next;
        Ok(now)
    }

    pub fn triage_summary(&self) -> triage::TriageSummary {
        let tickets = self.by_id.read();
        let mut summary = triage::TriageSummary::default();
        for ticket in tickets.values() {
            if ticket
                .initial_messages
                .iter()
                .any(|m| m.origin == Some(TicketMessageOrigin::AiSupport))
            {
                summary.ai_replied += 1;
                summary.closed_by_customer_after_ai +=
                    usize::from(ticket.closed_by_customer_after_ai);
            }
            if ticket.status != STATUS_OPEN {
                continue;
            }
            summary.ai_pending += usize::from(ticket.ai_pending());
            summary.manual += usize::from(triage::Queue::Manual.matches(ticket));
            summary.total += 1;
            summary.human_requested += usize::from(ticket.human_requested_at.is_some());
            if ticket.support_outcome == Some(SupportOutcome::AwaitingUserConfirmation) {
                summary.awaiting_user_confirmation += 1;
                continue;
            }
            if ticket.reply_status == REPLY_WAIT_ADMIN {
                summary.needs_human += 1;
            } else {
                summary.waiting_for_customer += 1;
            }
        }
        summary
    }

    pub fn messages(&self, ticket_id: &str) -> Vec<TicketMessage> {
        self.messages
            .read()
            .get(ticket_id)
            .cloned()
            .unwrap_or_default()
    }

    /// 最后一条消息
    fn last_message(&self, ticket_id: &str) -> Option<TicketMessage> {
        self.messages(ticket_id).into_iter().last()
    }

    /// 回复工单。返回工单快照。
    ///
    /// - 已关闭工单不可回复（管理员通过 admin 回复可重新打开）。
    /// - 连续两条来自同一方（last_message.user_id == user_id）拒绝。
    pub fn reply(&self, ticket_id: &str, user_id: &str, message: &str) -> Result<Ticket> {
        let mut tickets = self.by_id.write();
        let ticket = tickets
            .get_mut(ticket_id)
            .ok_or_else(|| anyhow::anyhow!("ticket not found"))?;
        if ticket.status == STATUS_CLOSED {
            anyhow::bail!("ticket is closed");
        }
        if let Some(last) = self.last_message(ticket_id) {
            if last.user_id == user_id {
                anyhow::bail!("please wait for the other party to reply");
            }
        }
        self.append_message(ticket, user_id, message, TicketMessageOrigin::Customer)
    }

    /// 管理员回复：可重新打开已关闭工单，无「等待对方」限制。
    pub fn reply_by_admin(&self, ticket_id: &str, admin_id: &str, message: &str) -> Result<Ticket> {
        let mut tickets = self.by_id.write();
        let ticket = tickets
            .get_mut(ticket_id)
            .ok_or_else(|| anyhow::anyhow!("ticket not found"))?;
        self.append_message(ticket, admin_id, message, TicketMessageOrigin::HumanSupport)
    }

    pub fn reply_by_operator_tool(
        &self,
        ticket_id: &str,
        admin_id: &str,
        message: &str,
    ) -> Result<Ticket> {
        let mut tickets = self.by_id.write();
        let ticket = tickets
            .get_mut(ticket_id)
            .ok_or_else(|| anyhow::anyhow!("ticket not found"))?;
        if ticket.human_requested_at.is_some() {
            anyhow::bail!("已请求人工客服，请直接在工单详情回复");
        }
        self.append_message(ticket, admin_id, message, TicketMessageOrigin::OperatorTool)
    }

    /// 追加消息并更新工单的 reply_status / status / updated_at。
    fn append_message(
        &self,
        stored: &mut Ticket,
        user_id: &str,
        message: &str,
        origin: TicketMessageOrigin,
    ) -> Result<Ticket> {
        let mut ticket = stored.clone();
        let now = chrono::Utc::now().timestamp();
        let msg = TicketMessage {
            id: uuid::Uuid::new_v4().to_string(),
            ticket_id: ticket.id.clone(),
            user_id: user_id.to_string(),
            message: message.to_string(),
            origin: Some(origin),
            created_at: now,
        };
        let is_admin = origin != TicketMessageOrigin::Customer;
        ticket.reply_status = if is_admin {
            REPLY_WAIT_USER
        } else {
            REPLY_WAIT_ADMIN
        };
        if is_admin {
            ticket.status = STATUS_OPEN;
            ticket.closed_by_customer_after_ai = false;
            ticket.hidden_by_owner = false;
            ticket.hidden_by_admin = false;
        }
        // Only an uninterrupted AI conversation may schedule a follow-up.
        // The customer turn and its queue marker share a single durable write.
        let follow_up = !is_admin
            && ticket.human_requested_at.is_none()
            && ticket.support_outcome == Some(SupportOutcome::AwaitingUserConfirmation)
            && ticket
                .initial_messages
                .last()
                .is_some_and(|last| last.origin == Some(TicketMessageOrigin::AiSupport))
            && ticket.automation.is_some();
        if follow_up {
            if let Some(previous) = ticket.automation.take() {
                let mut job = automation::Automation::queued(&msg, previous.turns);
                job.topics = previous.topics;
                ticket.automation = Some(job);
            }
            ticket.initial_messages.push(msg.clone());
        }
        if is_admin {
            ticket.automation = None;
            ticket.human_requested_at = None;
            ticket.support_outcome = None;
        } else if ticket.support_outcome == Some(SupportOutcome::AwaitingUserConfirmation) {
            ticket.support_outcome = Some(SupportOutcome::HumanRequired);
        }
        ticket.updated_at = now;
        if !follow_up {
            self.persist_message(&msg)?;
        }
        self.persist_ticket(&ticket)?;
        *stored = ticket.clone();
        self.messages
            .write()
            .entry(ticket.id.clone())
            .or_default()
            .push(msg);
        Ok(ticket)
    }

    /// 关闭工单
    pub fn close(&self, ticket_id: &str) -> Result<Ticket> {
        self.close_with_source(ticket_id, false, false)
    }

    pub fn close_by_operator_tool(&self, ticket_id: &str) -> Result<Ticket> {
        self.close_with_source(ticket_id, true, false)
    }

    pub fn close_by_customer(&self, ticket_id: &str) -> Result<Ticket> {
        self.close_with_source(ticket_id, false, true)
    }

    fn close_with_source(
        &self,
        ticket_id: &str,
        operator_tool: bool,
        customer: bool,
    ) -> Result<Ticket> {
        let mut tickets = self.by_id.write();
        let stored = tickets
            .get_mut(ticket_id)
            .ok_or_else(|| anyhow::anyhow!("ticket not found"))?;
        if operator_tool && stored.human_requested_at.is_some() {
            anyhow::bail!("已请求人工客服，请直接在工单详情关闭");
        }
        if operator_tool && stored.support_outcome == Some(SupportOutcome::AwaitingUserConfirmation)
        {
            anyhow::bail!("AI 已回复，等待用户确认是否解决");
        }
        let mut ticket = stored.clone();
        if let Some(job) = &mut ticket.automation {
            job.stop(None);
        }
        if ticket.status == STATUS_OPEN {
            ticket.closed_by_customer_after_ai = customer
                && ticket.support_outcome == Some(SupportOutcome::AwaitingUserConfirmation)
                && ticket
                    .initial_messages
                    .last()
                    .is_some_and(|m| m.origin == Some(TicketMessageOrigin::AiSupport));
        }
        ticket.status = STATUS_CLOSED;
        ticket.updated_at = chrono::Utc::now().timestamp();
        self.persist_ticket(&ticket)?;
        *stored = ticket.clone();
        Ok(ticket)
    }

    /// 删除用户的全部工单及消息（用户删除时清理，对齐 v2board delUser）。
    pub fn delete_by_user(&self, user_id: &str) {
        let ids: Vec<String> = self
            .by_id
            .read()
            .values()
            .filter(|t| t.user_id == user_id)
            .map(|t| t.id.clone())
            .collect();
        let mut by_id = self.by_id.write();
        let mut messages = self.messages.write();
        for id in &ids {
            by_id.remove(id);
            if let Some(list) = messages.remove(id) {
                for m in &list {
                    let _ = self.store.delete(&format!("ticket_msg:{}", m.id));
                }
            }
            let _ = self.store.delete(&format!("ticket:{}", id));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> TicketStore {
        TicketStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn only_model_guidance_posts_one_reply_and_waits_for_the_owner() {
        let s = store();
        let initial = s.create("owner", "使用咨询", 0, "钱包在哪里？").unwrap();
        assert_eq!(initial.support_outcome, Some(SupportOutcome::HumanRequired));
        assert_eq!(s.messages(&initial.id).len(), 1);
        assert!(s
            .publish_ai_reply(&initial.id, model::GroundedReply::test_wallet())
            .unwrap());
        assert!(!s
            .publish_ai_reply(&initial.id, model::GroundedReply::test_wallet())
            .unwrap());
        let ticket = s.get(&initial.id).unwrap();
        assert_eq!(ticket.status, STATUS_OPEN);
        assert_eq!(ticket.reply_status, REPLY_WAIT_USER);
        assert_eq!(
            ticket.support_outcome,
            Some(SupportOutcome::AwaitingUserConfirmation)
        );
        s.load().unwrap();
        let messages = s.messages(&ticket.id);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].origin, Some(TicketMessageOrigin::Customer));
        assert_eq!(messages[1].origin, Some(TicketMessageOrigin::AiSupport));
        assert_eq!(
            messages[1].message,
            "登录后在菜单中打开「钱包」，即可查看余额和记录。"
        );
        let summary = s.triage_summary();
        assert_eq!(summary.total, 1);
        assert_eq!(summary.awaiting_user_confirmation, 1);
        assert_eq!(summary.needs_human, 0);
        assert!(s.close_by_operator_tool(&ticket.id).is_err());
        let follow_up = s.reply(&ticket.id, "owner", "还没解决").unwrap();
        assert_eq!(
            follow_up.support_outcome,
            Some(SupportOutcome::HumanRequired)
        );
        assert_eq!(s.messages(&ticket.id).len(), 3);
        s.close(&ticket.id).unwrap();
        assert_eq!(s.triage_summary().total, 0);
    }

    #[test]
    fn queue_counters_distinguish_model_work_staff_replies_and_customer_closure() {
        let s = store();
        let id = s.create("owner", "咨询", 1, "钱包在哪").unwrap().id;
        assert_eq!(s.triage_summary().ai_pending, 1);
        assert_eq!(s.triage_summary().manual, 0);
        s.publish_ai_reply(&id, model::GroundedReply::test_wallet())
            .unwrap();
        assert!(triage::Queue::Confirmation.matches(&s.get(&id).unwrap()));
        s.close_by_customer(&id).unwrap();
        s.load().unwrap();
        assert_eq!(s.triage_summary().closed_by_customer_after_ai, 1);
        s.reply_by_admin(&id, "staff", "再核实").unwrap();
        let summary = s.triage_summary();
        assert_eq!(summary.closed_by_customer_after_ai, 0);
        assert_eq!(summary.waiting_for_customer, 1);
        assert_eq!(summary.needs_human, 0);
        assert_eq!(summary.ai_replied, 1);
    }

    #[test]
    fn refund_policy_is_local_and_cannot_resolve_a_disputed_charge() {
        let s = store();
        let ticket = s.create("owner", "退款", 1, "请问，可以退款吗？").unwrap();
        s.load().unwrap();
        let messages = s.messages(&ticket.id);
        assert_eq!(messages.len(), 2);
        assert_eq!(
            messages[1].origin,
            Some(TicketMessageOrigin::AutomatedSupport)
        );
        assert!(messages[1].message.starts_with("AIGX 不支持退款"));
        assert_eq!(ticket.status, STATUS_OPEN);
        assert_eq!(ticket.reply_status, REPLY_WAIT_USER);
        assert!(!s
            .publish_ai_reply(&ticket.id, model::GroundedReply::test_wallet())
            .unwrap());
        s.request_human(&ticket.id, "owner").unwrap();
        assert_eq!(s.get(&ticket.id).unwrap().reply_status, REPLY_WAIT_ADMIN);
        for (subject, question) in [
            ("重复扣费", "可以退款吗"),
            ("退款", "付款后没有到账，可以退款吗？"),
            ("退款", "请转人工"),
            ("退款", "充值未到账"),
            ("退款", "退款 a@example.test"),
        ] {
            let mixed = s.create("owner", subject, 1, question).unwrap();
            assert_eq!(mixed.reply_status, REPLY_WAIT_ADMIN);
            assert_eq!(s.messages(&mixed.id).len(), 1);
        }
    }

    #[test]
    fn mixed_sensitive_accounts_and_unknown_questions_never_post_a_template() {
        let s = store();
        for (subject, message) in [
            ("退款", "钱包在哪里"),
            ("使用帮助", "钱包在哪里？我的充值扣错了"),
            ("API 文档", "API 文档在哪里？联系人 a@example.test"),
            ("使用咨询", "替我调整余额"),
            ("问题", "请查看失败的路由"),
        ] {
            let ticket = s.create("owner", subject, 0, message).unwrap();
            assert_eq!(ticket.support_outcome, Some(SupportOutcome::HumanRequired));
            assert_eq!(ticket.status, STATUS_OPEN);
            assert_eq!(s.messages(&ticket.id).len(), 1);
        }
        assert_eq!(s.triage_summary().needs_human, 5);
    }

    #[test]
    fn human_handoff_is_owner_only_idempotent_and_not_satisfied_by_tools() {
        let s = store();
        let ticket = s.create("owner", "API 文档", 1, "API 文档在哪里").unwrap();
        assert!(s
            .publish_ai_reply(&ticket.id, model::GroundedReply::test_wallet())
            .unwrap());
        assert!(matches!(
            s.request_human(&ticket.id, "other"),
            Err(RequestHumanError::NotFound)
        ));
        assert_eq!(s.get(&ticket.id).unwrap().reply_status, REPLY_WAIT_USER);
        let timestamp = s.request_human(&ticket.id, "owner").unwrap();
        let saved: Ticket = s
            .store
            .get(&format!("ticket:{}", ticket.id))
            .unwrap()
            .unwrap();
        assert_eq!(saved.reply_status, REPLY_WAIT_ADMIN);
        assert_eq!(saved.human_requested_at, Some(timestamp));
        assert_eq!(s.request_human(&ticket.id, "owner").unwrap(), timestamp);
        s.load().unwrap();
        assert_eq!(
            s.get(&ticket.id).unwrap().human_requested_at,
            Some(timestamp)
        );
        assert!(s
            .reply_by_operator_tool(&ticket.id, "admin", "tool note")
            .is_err());
        assert!(s.close_by_operator_tool(&ticket.id).is_err());
        assert_eq!(s.messages(&ticket.id).len(), 2);
        let pending = s.triage_summary();
        assert_eq!(
            (pending.total, pending.needs_human, pending.human_requested),
            (1, 1, 1)
        );
        let after = s.reply_by_admin(&ticket.id, "admin", "human note").unwrap();
        assert_eq!(after.human_requested_at, None);
        assert_eq!(after.reply_status, REPLY_WAIT_USER);
        assert_eq!(
            s.messages(&ticket.id).last().unwrap().origin,
            Some(TicketMessageOrigin::HumanSupport)
        );
        s.reply_by_operator_tool(&ticket.id, "admin", "confirmed operator tool note")
            .unwrap();
        assert_eq!(
            s.messages(&ticket.id).last().unwrap().origin,
            Some(TicketMessageOrigin::OperatorTool)
        );
        s.close(&ticket.id).unwrap();
        assert!(matches!(
            s.request_human(&ticket.id, "owner"),
            Err(RequestHumanError::NotOpen)
        ));
    }

    #[test]
    fn legacy_handoff_already_requested_loads_as_waiting_for_staff() {
        let s = store();
        let fresh = s.create("owner", "API 文档", 0, "API 文档在哪里").unwrap();
        assert!(s
            .publish_ai_reply(&fresh.id, model::GroundedReply::test_wallet())
            .unwrap());
        let mut ticket = s.get(&fresh.id).unwrap();
        ticket.human_requested_at = Some(ticket.created_at);
        ticket.support_outcome = Some(SupportOutcome::HumanRequired);
        assert_eq!(ticket.reply_status, REPLY_WAIT_USER);
        s.persist_ticket(&ticket).unwrap();
        s.load().unwrap();
        let loaded = s.get(&ticket.id).unwrap();
        assert_eq!(loaded.human_requested_at, ticket.human_requested_at);
        assert_eq!(loaded.reply_status, REPLY_WAIT_ADMIN);
        assert_eq!(s.triage_summary().human_requested, 1);
        assert_eq!(s.messages(&ticket.id).len(), 2);
    }

    #[test]
    fn late_model_reply_cannot_override_handoff_closure_or_staff() {
        let s = store();
        let new_ticket = || s.create("owner", "使用咨询", 0, "如何设置？").unwrap().id;
        let handoff = new_ticket();
        s.request_human(&handoff, "owner").unwrap();
        let closed = new_ticket();
        s.close(&closed).unwrap();
        let staffed = new_ticket();
        s.reply_by_admin(&staffed, "admin", "已人工回复").unwrap();
        for id in [handoff, closed, staffed] {
            assert!(!s
                .publish_ai_reply(&id, model::GroundedReply::test_wallet())
                .unwrap());
            assert!(s
                .messages(&id)
                .iter()
                .all(|m| m.origin != Some(TicketMessageOrigin::AiSupport)));
        }
    }

    #[test]
    fn create_and_reply() {
        let s = store();
        let t = s.create("u1", "求助", 1, "连不上").unwrap();
        assert_eq!(t.status, STATUS_OPEN);
        assert_eq!(s.messages(&t.id).len(), 1);

        // 用户连续两条应被拒
        assert!(s.reply(&t.id, "u1", "再补充").is_err());
        // 管理员回复成功
        let t2 = s.reply_by_admin(&t.id, "admin", "已处理").unwrap();
        assert_eq!(t2.reply_status, REPLY_WAIT_USER);
        // 用户再回复成功
        let t3 = s.reply(&t.id, "u1", "谢谢").unwrap();
        assert_eq!(t3.reply_status, REPLY_WAIT_ADMIN);
    }

    #[test]
    fn close_and_admin_reopen() {
        let s = store();
        let t = s.create("u1", "问题", 0, "内容").unwrap();
        let closed = s.close(&t.id).unwrap();
        assert_eq!(closed.status, STATUS_CLOSED);
        // 已关闭用户不可回复
        assert!(s.reply(&t.id, "u1", "追问").is_err());
        // 管理员回复重新打开
        let reopened = s.reply_by_admin(&t.id, "admin", "补答").unwrap();
        assert_eq!(reopened.status, STATUS_OPEN);
    }

    #[test]
    fn hidden_closed_tickets_keep_records_and_reappear_if_reopened() {
        let s = store();
        let t = s.create("owner", "subject", 1, "message").unwrap();
        assert!(matches!(
            s.hide_closed(&t.id, Some("other")),
            Err(HideTicketError::NotFound)
        ));
        assert!(matches!(
            s.hide_closed(&t.id, None),
            Err(HideTicketError::NotClosed)
        ));
        s.close(&t.id).unwrap();
        assert!(s.hide_closed(&t.id, Some("owner")).unwrap());
        assert!(!s.hide_closed(&t.id, Some("owner")).unwrap());
        assert!(s.list_by_user("owner").is_empty());
        assert_eq!(s.list_all().len(), 1);
        assert!(s.hide_closed(&t.id, None).unwrap());
        assert!(s.list_all().is_empty());
        s.load().unwrap();
        assert!(s.list_all().is_empty());
        assert!(s.list_by_user("owner").is_empty());
        assert_eq!(s.messages(&t.id).len(), 1);
        s.reply_by_admin(&t.id, "admin", "follow-up").unwrap();
        assert_eq!(s.list_all().len(), 1);
        assert_eq!(s.list_by_user("owner").len(), 1);
        assert!(matches!(
            s.hide_closed(&t.id, Some("owner")),
            Err(HideTicketError::NotClosed)
        ));
    }

    #[test]
    fn concurrent_archive_cannot_hide_a_reopened_ticket() {
        let s = Arc::new(store());
        let t = s.create("owner", "subject", 1, "message").unwrap();
        s.close(&t.id).unwrap();
        let gate = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let archive = scope.spawn(|| {
                gate.wait();
                s.hide_closed(&t.id, Some("owner"))
            });
            gate.wait();
            s.reply_by_admin(&t.id, "admin", "please retry").unwrap();
            let result = archive.join().unwrap();
            assert!(matches!(result, Ok(true) | Err(HideTicketError::NotClosed)));
        });
        let visible = s.list_by_user("owner");
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].status, STATUS_OPEN);
    }

    #[test]
    fn list_and_delete_by_user() {
        let s = store();
        s.create("u1", "a", 0, "1").unwrap();
        s.create("u1", "b", 0, "2").unwrap();
        s.create("u2", "c", 0, "3").unwrap();
        assert_eq!(s.list_by_user("u1").len(), 2);
        assert_eq!(s.list_all().len(), 3);
        s.delete_by_user("u1");
        assert_eq!(s.list_all().len(), 1);
        assert_eq!(s.messages(&s.list_all()[0].id).len(), 1);
    }
}
