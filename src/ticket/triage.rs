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
    pub ai_pending: usize,
    pub manual: usize,
    pub waiting_for_customer: usize,
    pub ai_replied: usize,
    pub closed_by_customer_after_ai: usize,
    pub needs_human: usize,
    pub human_requested: usize,
    pub draft_ready: usize,
    pub awaiting_user_confirmation: usize,
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Queue {
    Manual,
    Requested,
    Processing,
    Confirmation,
}

impl Queue {
    pub fn matches(self, row: &Ticket) -> bool {
        row.status == super::STATUS_OPEN
            && match self {
                Self::Manual => row.reply_status == super::REPLY_WAIT_ADMIN && !row.ai_pending(),
                Self::Requested => row.human_requested_at.is_some(),
                Self::Processing => row.ai_pending(),
                Self::Confirmation => {
                    row.support_outcome == Some(super::SupportOutcome::AwaitingUserConfirmation)
                }
            }
    }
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

/// A policy question is resolved locally. Requiring both fields to be
/// unambiguous keeps payment discrepancies and mixed requests with staff.
pub(super) fn refund_policy(subject: &str, question: &str) -> Option<&'static str> {
    fn simple(line: &str) -> bool {
        let text = line
            .trim_start_matches("请问")
            .trim_start_matches(['，', ' ']);
        matches!(
            text,
            "退款"
                | "退费"
                | "退款政策"
                | "申请退款"
                | "我想退款"
                | "我要退款"
                | "能退款吗"
                | "能不能退款"
                | "可以退款吗"
                | "支持退款吗"
                | "是否支持退款"
                | "怎么退款"
                | "如何退款"
                | "如何申请退款"
                | "如何退费"
                | "可以退费吗"
                | "退款怎么操作"
                | "充值可以退款吗"
                | "余额可以退款吗"
                | "订阅可以退款吗"
                | "refund"
                | "refund policy"
                | "refund request"
                | "can i get a refund"
                | "do you offer refunds"
                | "how do i get a refund"
                | "i want a refund"
        )
    }
    let title = normalize(subject)?;
    let message = normalize(question)?;
    if !simple(&message)
        || !(simple(&title)
            || matches!(
                title.as_str(),
                "咨询" | "使用咨询" | "问题" | "帮助" | "售后" | "help" | "question"
            ))
    {
        return None;
    }
    Some(if message.is_ascii() {
        "AIGX does not support refunds. If you see a duplicate charge or a missing credit, request human support to check the transaction. Never send passwords or API keys."
    } else {
        "AIGX 不支持退款。如果你遇到重复扣费、充值未到账或金额异常，请点击「申请人工」核对账目。请勿发送密码、验证码或密钥。"
    })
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
                "退费",
                "退钱",
                "重复扣",
                "多扣",
                "少到账",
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
