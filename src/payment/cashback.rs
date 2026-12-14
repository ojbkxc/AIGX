//! Verified CNY top-ups can create a durable payout instruction. It is stored
//! in the same write that marks the buyer’s order paid, not in a separate queue.

use serde::{Deserialize, Serialize};

use super::TopUpOrder;

pub(crate) const RATE_PERCENT: i64 = 5;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct CashbackInstruction {
    pub inviter_id: String,
    pub receipt: CashbackReceipt,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct CashbackReceipt {
    pub created_at: i64,
    pub invitee: String,
    pub paid_cents: i64,
    pub cashback_quota: i64,
}

#[derive(Clone, Copy)]
pub(crate) enum CashbackBasis {
    Epay(i64),
    DocumentedManual,
    Ineligible,
}

impl CashbackBasis {
    pub(crate) fn paid_cents(self, order: &TopUpOrder) -> Option<i64> {
        match self {
            // Epay's current checkout writes USR orders; Stripe writes STP
            // and is USD-only. Older/uncertain provenance cannot earn a payout.
            Self::Epay(cents)
                if order.trade_no.starts_with("USR")
                    && order.payment_method != super::MANUAL_TOPUP_METHOD
                    && order.payment_method != "stripe" =>
            {
                Some(cents)
            }
            // Amount-only settlement uses a synthesized order identifier, not
            // an external transaction reference. It still credits the buyer.
            Self::DocumentedManual if order.payment_method == super::MANUAL_TOPUP_METHOD => order
                .manual_evidence
                .as_ref()
                .filter(|evidence| !evidence.reference.starts_with("internal-order:"))
                .map(|evidence| evidence.paid_cents),
            _ => None,
        }
    }
}

/// Parse signed gateway amounts without binary-floating-point rounding.
pub(crate) fn parse_cny_cents(raw: &str) -> Option<i64> {
    let (whole, fraction) = match raw.split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return None,
        None => (raw, ""),
    };
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole: i64 = whole.parse().ok()?;
    let fraction = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<i64>().ok()? * 10,
        _ => fraction.parse().ok()?,
    };
    let cents = whole.checked_mul(100)?.checked_add(fraction)?;
    (cents > 0).then_some(cents)
}

/// Calculate floor(paid cents × 5 × quota per yuan / 10,000). The configured
/// rate is a float; use its shortest decimal spelling for integer arithmetic so
/// a boundary such as 62.50 quota/Yuan × 32 cents cannot round below 1.
pub(crate) fn cashback_quota(paid_cents: i64, quota_per_yuan: f64) -> Option<i64> {
    if paid_cents <= 0 || !quota_per_yuan.is_finite() || quota_per_yuan <= 0.0 {
        return None;
    }
    let rate = quota_per_yuan.to_string();
    let (whole, fractional) = rate.split_once('.').unwrap_or((&rate, ""));
    let scale = 10_i128.checked_pow(fractional.len().try_into().ok()?)?;
    let mantissa = whole
        .parse::<i128>()
        .ok()?
        .checked_mul(scale)?
        .checked_add(if fractional.is_empty() {
            0
        } else {
            fractional.parse().ok()?
        })?;
    let quota = i128::from(paid_cents)
        .checked_mul(i128::from(RATE_PERCENT))?
        .checked_mul(mantissa)?
        .checked_div(10_000_i128.checked_mul(scale)?)?;
    i64::try_from(quota).ok()
}

pub(crate) fn mask_email(email: &str) -> String {
    email
        .split_once('@')
        .and_then(|(name, _)| name.chars().next())
        .map_or_else(|| "***".into(), |first| format!("{first}***@***"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_amount_parser_accepts_exact_positive_cents_only() {
        for (raw, expected) in [("1", 100), ("0.01", 1), ("2.4", 240), ("35.09", 3509)] {
            assert_eq!(parse_cny_cents(raw), Some(expected), "{raw}");
        }
        for raw in [
            "+1.00",
            "1e1",
            "1.001",
            "NaN",
            "0.00",
            "-1",
            "1.",
            "92233720368547759",
        ] {
            assert_eq!(parse_cny_cents(raw), None, "{raw}");
        }
    }

    #[test]
    fn reward_rounds_down_in_internal_quota() {
        assert_eq!(cashback_quota(10_000, 200.0), Some(1000));
        assert_eq!(cashback_quota(32, 62.5), Some(1));
        assert_eq!(cashback_quota(31, 62.5), Some(0));
        assert_eq!(cashback_quota(199, 19.95), Some(1));
        assert_eq!(cashback_quota(0, 200.0), None);
    }

    #[test]
    fn mask_does_not_return_domain_or_user_identity() {
        assert_eq!(mask_email("alice@example.org"), "a***@***");
        assert_eq!(mask_email(""), "***");
    }
}
