//! Queue size and safe reasons for manual review.

use super::{Ticket, TicketMessage};
use serde::Serialize;

const MAX_HISTORY: usize = 8;
const MAX_TEXT_BYTES: usize = 512;

#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SupportTriage {
    HumanRequired { reason: &'static str },
}

#[derive(Debug, Default, Serialize)]
pub struct TriageSummary {
    pub total: usize,
    pub needs_human: usize,
    pub human_requested: usize,
    pub draft_ready: usize,
    pub awaiting_user_confirmation: usize,
}

fn normalize(text: &str) -> Option<String> {
    if text.len() > MAX_TEXT_BYTES {
        return None;
    }
    let text = text
        .trim()
        .trim_end_matches(['?', '？', '。', '!', '！', '.']);
    Some(
        text.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase(),
    )
}

/// Categorize manual review without placing the original text in any draft.
pub fn human_reason(ticket: &Ticket, messages: &[TicketMessage]) -> &'static str {
    if ticket.human_requested_at.is_some() {
        return "human_requested";
    }
    let is_billing = |text: &str| {
        normalize(text).is_some_and(|line| {
            [
                "支付",
                "付款",
                "款项",
                "充值",
                "退款",
                "到账",
                "扣费",
                "补加",
                "payment",
                "refund",
                "chargeback",
                "top-up",
                "top up",
            ]
            .iter()
            .any(|token| line.contains(*token))
        })
    };
    if is_billing(&ticket.subject)
        || messages
            .iter()
            .rev()
            .take(MAX_HISTORY)
            .any(|message| message.user_id == ticket.user_id && is_billing(&message.message))
    {
        "billing_review"
    } else {
        "manual_review"
    }
}
