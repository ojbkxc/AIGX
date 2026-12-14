//! Strict local support rules. No model calls, writes, or use of customer text in drafts.

use super::{SupportOutcome, Ticket, TicketMessage, TicketMessageOrigin, STATUS_OPEN};
use serde::Serialize;

const MAX_HISTORY: usize = 8;
const MAX_TEXT_BYTES: usize = 512;

#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SupportTriage {
    DraftReady {
        reason: &'static str,
        draft: &'static str,
    },
    HumanRequired {
        reason: &'static str,
    },
}

#[derive(Debug, Default, Serialize)]
pub struct TriageSummary {
    pub total: usize,
    pub needs_human: usize,
    pub human_requested: usize,
    pub draft_ready: usize,
    pub awaiting_user_confirmation: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Intent {
    ApiDocs,
    ModelSetup,
    WalletLocation,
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

fn intent(text: &str) -> Option<Intent> {
    match text {
        "api 文档"
        | "api文档"
        | "api 文档在哪里"
        | "api文档在哪里"
        | "api 文档在哪"
        | "api docs"
        | "where are the api docs"
        | "where is the api documentation" => Some(Intent::ApiDocs),
        "模型配置"
        | "模型怎么配置"
        | "如何配置模型"
        | "如何选择模型"
        | "如何配置 base url"
        | "model setup"
        | "how do i configure a model"
        | "how do i choose a model" => Some(Intent::ModelSetup),
        "钱包在哪里"
        | "钱包在哪"
        | "怎么打开钱包"
        | "如何打开钱包"
        | "where is my wallet"
        | "where is the wallet"
        | "how do i open my wallet" => Some(Intent::WalletLocation),
        _ => None,
    }
}

fn harmless_subject(text: &str) -> bool {
    matches!(
        text,
        "" | "咨询" | "使用咨询" | "帮助" | "使用帮助" | "support" | "help" | "question"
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

pub fn classify(ticket: &Ticket, messages: &[TicketMessage]) -> SupportTriage {
    use SupportTriage::{DraftReady, HumanRequired};
    if ticket.status != STATUS_OPEN {
        return HumanRequired {
            reason: "ticket_closed",
        };
    }
    if ticket.human_requested_at.is_some() {
        return HumanRequired {
            reason: "human_requested",
        };
    }
    if ticket.support_outcome == Some(SupportOutcome::HumanRequired) {
        return HumanRequired {
            reason: human_reason(ticket, messages),
        };
    }
    // A tiny history budget keeps classification predictable. Refuse long
    // threads rather than skipping hidden context such as a payment or secret.
    if messages.is_empty() || messages.len() > MAX_HISTORY {
        return HumanRequired {
            reason: "manual_review",
        };
    }
    let Some(subject) = normalize(&ticket.subject) else {
        return HumanRequired {
            reason: "manual_review",
        };
    };
    let subject_intent = intent(&subject);
    if subject_intent.is_none() && !harmless_subject(&subject) {
        return HumanRequired {
            reason: "manual_review",
        };
    }

    // Every customer message must be an exact expression of the same
    // informational request; letter-case and terminal punctuation are ignored.
    // Anything else goes to a person. No arbitrary keywords or partial hits.
    let mut matched = None;
    for message in messages {
        let from_customer = message.user_id == ticket.user_id
            && matches!(message.origin, None | Some(TicketMessageOrigin::Customer));
        if !from_customer {
            continue;
        }
        let Some(candidate) = normalize(&message.message).as_deref().and_then(intent) else {
            return HumanRequired {
                reason: "manual_review",
            };
        };
        if matched.is_some_and(|previous| previous != candidate)
            || subject_intent.is_some_and(|expected| expected != candidate)
        {
            return HumanRequired {
                reason: "manual_review",
            };
        }
        matched = Some(candidate);
    }

    match matched {
        Some(Intent::ApiDocs) => DraftReady {
            reason: "api_docs",
            draft: "登录后打开「密钥」里的「接入文档」，可查看网关地址和请求示例。请勿在工单中粘贴 API 密钥。",
        },
        Some(Intent::ModelSetup) => DraftReady {
            reason: "model_setup",
            draft: "请先在「模型价格」查找当前账号可用的模型，再按照「密钥 → 接入文档」核对网关地址和模型名称。请勿发送 API 密钥。",
        },
        Some(Intent::WalletLocation) => DraftReady {
            reason: "wallet_location",
            draft: "登录后在菜单中打开「钱包」，即可查看余额及相关记录。",
        },
        None => HumanRequired { reason: "manual_review" },
    }
}
