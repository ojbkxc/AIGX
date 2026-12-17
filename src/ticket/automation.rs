//! The ticket itself is the durable work item. A lease names one customer
//! message and one attempt, so a late completion can never answer a new turn.
use super::{
    model, SupportOutcome, Ticket, TicketMessage, TicketMessageOrigin, TicketStore,
    REPLY_WAIT_ADMIN, REPLY_WAIT_USER, STATUS_OPEN,
};
use crate::api::openai::AppState;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const MAX_ATTEMPTS: u8 = 2;
const MAX_TURNS: u8 = 3;
const BUSY_BACKOFF_SECS: i64 = 65;
const MAX_QUEUE_WAIT_SECS: i64 = 195;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Review {
    Private,
    HumanRequested,
    HighPriority,
    NotConfigured,
    Busy,
    Unavailable,
    Unsupported,
    Unresolved,
    Repeated,
    TurnLimit,
    NoEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Automation {
    message_id: String,
    #[serde(default)]
    pub(crate) topics: Vec<model::Article>,
    pub turns: u8,
    pub attempts: u8,
    pub due_at: Option<i64>,
    pub reason: Option<Review>,
    pub answered_at: Option<i64>,
}

impl Automation {
    pub(super) fn queued(message: &TicketMessage, turns: u8) -> Self {
        Self {
            message_id: message.id.clone(),
            topics: Vec::new(),
            turns,
            attempts: 0,
            due_at: Some(message.created_at),
            reason: None,
            answered_at: None,
        }
    }

    pub(super) fn stop(&mut self, reason: Option<Review>) {
        self.due_at = None;
        self.reason = reason;
    }
}

impl Ticket {
    pub(crate) fn ai_pending(&self) -> bool {
        self.status == STATUS_OPEN
            && self.reply_status == REPLY_WAIT_ADMIN
            && self.human_requested_at.is_none()
            && self.support_outcome == Some(SupportOutcome::HumanRequired)
            && self
                .automation
                .as_ref()
                .is_some_and(|job| job.due_at.is_some())
    }
}

struct Work {
    ticket_id: String,
    message_id: String,
    subject: String,
    owner: String,
    covered: Vec<model::Article>,
    at: i64,
    question: String,
    attempt: u8,
    lease_until: i64,
}

impl TicketStore {
    fn claim_ai(&self, id: &str, now: i64) -> Result<Option<Work>> {
        let mut tickets = self.by_id.write();
        let Some(current) = tickets.get_mut(id).filter(|t| t.ai_pending()) else {
            return Ok(None);
        };
        let mut next = current.clone();
        let Some(job) = next
            .automation
            .as_mut()
            .filter(|j| j.due_at.is_some_and(|at| at <= now))
        else {
            return Ok(None);
        };
        let messages = self.messages.read();
        let Some(last) = messages.get(id).and_then(|m| m.last()) else {
            return Ok(None);
        };
        let reason = if last.id != job.message_id
            || last.origin != Some(TicketMessageOrigin::Customer)
            || last.user_id != next.user_id
            || next.initial_messages.last().map(|m| &m.id) != Some(&last.id)
        {
            Some(Review::Unsupported)
        } else if job.turns >= MAX_TURNS {
            Some(Review::TurnLimit)
        } else if job.reason == Some(Review::Busy)
            && now >= last.created_at.saturating_add(MAX_QUEUE_WAIT_SECS)
        {
            Some(Review::Busy)
        } else if job.attempts >= MAX_ATTEMPTS {
            Some(Review::Unavailable)
        } else {
            model::screen(&next.subject, &last.message, next.level)
        };
        let work = if let Some(reason) = reason {
            if reason == Review::HumanRequested {
                next.human_requested_at = Some(now);
            }
            job.stop(Some(reason));
            None
        } else {
            job.attempts += 1;
            job.due_at = Some(now + 30);
            job.reason = None;
            Some(Work {
                ticket_id: id.to_owned(),
                message_id: job.message_id.clone(),
                subject: next.subject.clone(),
                owner: next.user_id.clone(),
                covered: job.topics.clone(),
                at: last.created_at,
                question: last.message.clone(),
                attempt: job.attempts,
                lease_until: now + 30,
            })
        };
        drop(messages);
        self.persist_ticket(&next)?;
        *current = next;
        Ok(work)
    }

    fn finish_ai(
        &self,
        work: &Work,
        result: Result<model::GroundedReply, Review>,
        now: i64,
    ) -> Result<bool> {
        let mut tickets = self.by_id.write();
        let Some(current) = tickets.get_mut(&work.ticket_id).filter(|t| t.ai_pending()) else {
            return Ok(false);
        };
        let mut next = current.clone();
        let Some(job) = next.automation.as_mut().filter(|j| {
            j.message_id == work.message_id
                && j.attempts == work.attempt
                && j.due_at == Some(work.lease_until)
                && j.reason.is_none()
        }) else {
            return Ok(false);
        };
        let mut messages = self.messages.write();
        let Some(thread) = messages.get_mut(&work.ticket_id) else {
            return Ok(false);
        };
        if thread.last().map(|m| &m.id) != Some(&work.message_id) {
            return Ok(false);
        }
        let answer = result
            .and_then(|reply| {
                if reply
                    .topics()
                    .iter()
                    .all(|article| job.topics.contains(article))
                {
                    return Err(Review::Repeated);
                }
                job.topics.extend_from_slice(reply.topics());
                Ok(reply.into_text())
            })
            .and_then(|text| {
                if thread.iter().any(|msg| {
                    msg.origin == Some(TicketMessageOrigin::AiSupport) && msg.message == text
                }) {
                    Err(Review::Repeated)
                } else {
                    Ok(text)
                }
            });
        let message = match answer {
            Ok(text) => {
                let message = TicketMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    ticket_id: next.id.clone(),
                    user_id: "system:support".into(),
                    message: text,
                    origin: Some(TicketMessageOrigin::AiSupport),
                    created_at: now,
                };
                job.stop(None);
                job.turns += 1;
                job.answered_at = Some(now);
                next.initial_messages.push(message.clone());
                next.reply_status = REPLY_WAIT_USER;
                next.support_outcome = Some(SupportOutcome::AwaitingUserConfirmation);
                next.updated_at = now;
                Some(message)
            }
            Err(reason) => {
                job.stop(Some(reason));
                if reason == Review::Busy {
                    // Local capacity was rejected before dispatch. Refund the
                    // reserved attempt, but keep a bounded queue deadline.
                    job.attempts -= 1;
                    let deadline = work.at.saturating_add(MAX_QUEUE_WAIT_SECS);
                    if now < deadline {
                        job.due_at = Some(now.saturating_add(BUSY_BACKOFF_SECS).min(deadline));
                    }
                } else if reason == Review::Unavailable && work.attempt < MAX_ATTEMPTS {
                    job.due_at = Some(now + 15);
                }
                None
            }
        };
        self.persist_ticket(&next)?;
        *current = next;
        if let Some(message) = message {
            thread.push(message);
            return Ok(true);
        }
        Ok(false)
    }

    #[cfg(test)]
    pub(super) fn publish_ai_reply(&self, id: &str, reply: model::GroundedReply) -> Result<bool> {
        let now = chrono::Utc::now().timestamp();
        let Some(work) = self.claim_ai(id, now)? else {
            return Ok(false);
        };
        self.finish_ai(&work, Ok(reply), now)
    }

    fn due_ids(&self, now: i64) -> Vec<String> {
        let tickets = self.by_id.read();
        let mut due: Vec<_> = tickets
            .values()
            .filter(|t| t.ai_pending())
            .filter_map(|t| Some((t.automation.as_ref()?.due_at?, t.id.as_str())))
            .filter(|(at, _)| *at <= now)
            .collect();
        due.sort_unstable();
        due.into_iter()
            .take(3)
            .map(|(_, id)| id.to_owned())
            .collect()
    }
}

async fn process(state: &AppState, id: &str) -> Result<bool> {
    let store = &state.ticket_store;
    let Some(work) = store.claim_ai(id, chrono::Utc::now().timestamp())? else {
        return Ok(false);
    };
    let result = model::try_reply(state, &work.subject, &work.question, &work.covered)
        .await
        .and_then(|reply| reply.verify(state, &work.owner, work.at, &work.question));
    store.finish_ai(&work, result, chrono::Utc::now().timestamp())
}

async fn dispatch(state: &AppState, id: &str) -> bool {
    process(state, id).await.unwrap_or_else(|_| {
        tracing::warn!(ticket_id = %id, "Ticket processing interrupted; durable lease will expire");
        false
    })
}

/// Return fast answers inline. A slow model or disconnected client never
/// cancels the worker. A restart is covered by the same persisted lease.
pub(crate) async fn kick(state: &AppState, ticket: Ticket) -> Ticket {
    if !ticket.ai_pending() {
        return ticket;
    }
    let owned = state.clone();
    let id = ticket.id.clone();
    let task = tokio::spawn(async move { dispatch(&owned, &id).await });
    let _ = tokio::time::timeout(Duration::from_millis(1500), task).await;
    state.ticket_store.get(&ticket.id).unwrap_or(ticket)
}

pub(crate) async fn recover(state: &AppState) -> u64 {
    let ids = state.ticket_store.due_ids(chrono::Utc::now().timestamp());
    let outcomes = futures::future::join_all(
        ids.into_iter()
            .map(|id| async move { dispatch(state, &id).await }),
    )
    .await;
    outcomes.into_iter().filter(|sent| *sent).count() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::FileStore;
    use std::sync::Arc;

    #[test]
    fn crash_recovery_rejects_old_attempt_and_old_turn_and_deduplicates_answers() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_owned()));
        let store = TicketStore::new(db.clone());
        let ticket = store.create("u", "咨询", 1, "钱包在哪").unwrap();
        let id = &ticket.id;
        let now = ticket.created_at;
        let first = store.claim_ai(id, now).unwrap().unwrap();
        assert!(store.claim_ai(id, now).unwrap().is_none());
        let store = TicketStore::new(db);
        assert!(store.due_ids(now + 29).is_empty());
        assert_eq!(store.due_ids(now + 30), vec![id.clone()]);
        let next = store.claim_ai(id, now + 31).unwrap().unwrap();
        let answer = || Ok(model::GroundedReply::test_wallet());
        assert!(!store.finish_ai(&first, answer(), now + 31).unwrap());
        assert!(store.finish_ai(&next, answer(), now + 32).unwrap());
        store.reply(id, "u", "模型名称在哪").unwrap();
        store.load().unwrap();
        let other = store.claim_ai(id, now + 33).unwrap().unwrap();
        assert!(!store.finish_ai(&first, answer(), now + 34).unwrap());
        assert!(!store.finish_ai(&other, answer(), now + 35).unwrap());
        let saved = store.get(id).unwrap();
        assert_eq!(saved.reply_status, REPLY_WAIT_ADMIN);
        assert_eq!(saved.automation.unwrap().reason, Some(Review::Repeated));
        assert_eq!(store.messages(id).len(), 3);
    }

    #[test]
    fn temporary_failure_has_one_retry_and_staff_can_take_over_mid_call() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = TicketStore::new(Arc::new(FileStore::new(dir.path().to_owned())));
        let ticket = store.create("u", "咨询", 0, "钱包在哪").unwrap();
        let now = ticket.created_at;
        let id = &ticket.id;
        let work = store.claim_ai(id, now).unwrap().unwrap();
        store
            .finish_ai(&work, Err(Review::Unavailable), now)
            .unwrap();
        assert!(store.claim_ai(id, now + 14).unwrap().is_none());
        let retry = store.claim_ai(id, now + 15).unwrap().unwrap();
        store
            .finish_ai(&retry, Err(Review::Busy), now + 16)
            .unwrap();
        assert_eq!(store.get(id).unwrap().automation.unwrap().attempts, 1);
        assert_eq!(store.due_ids(now + 81), vec![id.clone()]);
        let retry_after_queue = store.claim_ai(id, now + 81).unwrap().unwrap();
        assert!(!store
            .finish_ai(&retry, Ok(model::GroundedReply::test_wallet()), now + 81)
            .unwrap());
        store
            .finish_ai(&retry_after_queue, Err(Review::Busy), now + 81)
            .unwrap();
        assert_eq!(store.get(id).unwrap().automation.unwrap().attempts, 1);
        assert!(store.claim_ai(id, now + 195).unwrap().is_none());
        assert!(store.due_ids(now + 200).is_empty());
        let active = store.create("u", "咨询", 0, "模型在哪里").unwrap();
        let work = store
            .claim_ai(&active.id, active.created_at)
            .unwrap()
            .unwrap();
        store
            .reply_by_admin(&active.id, "staff", "我来处理")
            .unwrap();
        assert!(!store
            .finish_ai(&work, Ok(model::GroundedReply::test_wallet()), now)
            .unwrap());
        store.reply(&active.id, "u", "谢谢").unwrap();
        assert!(!store.get(&active.id).unwrap().ai_pending());
    }
}
