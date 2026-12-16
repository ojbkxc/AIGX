//! Schema and comparison contract for separately confirmed supplier tariffs.
//! This module is tested in isolation until a durable channel incarnation and
//! an administrator confirmation flow exist. Legacy amounts are never evidence.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

const MAX_EXACT_NANO_CNY: u64 = (1_u64 << 53) - 1;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(transparent)]
struct NanoCny(u64);

#[derive(Clone, Copy)]
enum Dimension {
    Request,
    Input,
    Output,
    CacheRead,
    CacheWrite,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "basis", rename_all = "snake_case", deny_unknown_fields)]
enum Terms {
    Free {},
    PerRequest {
        amount: NanoCny,
    },
    PerMillionTokens {
        input: Option<NanoCny>,
        output: Option<NanoCny>,
        cache_read: Option<NanoCny>,
        cache_write: Option<NanoCny>,
    },
}

impl Terms {
    fn amount(&self, dimension: Dimension) -> Option<NanoCny> {
        use Dimension::*;
        match (self, dimension) {
            (Self::PerRequest { amount }, Request) => Some(*amount),
            (Self::PerMillionTokens { input, .. }, Input) => *input,
            (Self::PerMillionTokens { output, .. }, Output) => *output,
            (Self::PerMillionTokens { cache_read, .. }, CacheRead) => *cache_read,
            (Self::PerMillionTokens { cache_write, .. }, CacheWrite) => *cache_write,
            _ => None,
        }
    }

    fn valid(&self) -> bool {
        if matches!(self, Self::Free { .. }) {
            return true;
        }
        use Dimension::*;
        let mut amounts = [Request, Input, Output, CacheRead, CacheWrite]
            .into_iter()
            .filter_map(|d| self.amount(d));
        amounts
            .next()
            .is_some_and(|amount| amount.0 <= MAX_EXACT_NANO_CNY)
            && amounts.all(|amount| amount.0 <= MAX_EXACT_NANO_CNY)
    }
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Currency {
    Cny,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Evidence {
    Contract,
    SupplierPriceSheet,
    Invoice,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ConfirmedTariffV1 {
    channel_id: String,
    incarnation: String,
    upstream_model: String,
    revision: String,
    currency: Currency,
    evidence: Evidence,
    confirmed_at: i64,
    terms: Terms,
}

struct VerifiedTarget<'a> {
    channel_id: &'a str,
    incarnation: &'a str,
    upstream_model: &'a str,
    revision: &'a str,
}

fn canonical_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value)
        .is_ok_and(|id| !id.is_nil() && id.hyphenated().to_string() == value)
}

impl ConfirmedTariffV1 {
    fn matches_target(&self, expected: &VerifiedTarget<'_>) -> bool {
        !self.channel_id.trim().is_empty()
            && !self.upstream_model.trim().is_empty()
            && self.channel_id == expected.channel_id
            && self.upstream_model == expected.upstream_model
            && self.incarnation == expected.incarnation
            && self.revision == expected.revision
            && canonical_uuid(&self.incarnation)
            && canonical_uuid(&self.revision)
            && self.confirmed_at > 0
            && self.currency == Currency::Cny
            && self.terms.valid()
    }

    fn compare_cny(
        &self,
        expected: VerifiedTarget<'_>,
        sale_cny: &Terms,
        dimension: Dimension,
    ) -> Option<Ordering> {
        if !self.matches_target(&expected) || !sale_cny.valid() {
            return None;
        }
        let sale = sale_cny.amount(dimension)?;
        let procurement = self.terms.amount(dimension)?;
        Some(sale.0.cmp(&procurement.0))
    }
}

#[derive(Clone, Copy)]
struct MeasuredUsage {
    fresh_input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
}

impl MeasuredUsage {
    /// The caller must know that write tokens are billed separately from the prompt.
    fn openai(
        prompt_input: Option<u64>,
        output: Option<u64>,
        cache_read: Option<u64>,
        cache_write_outside_prompt: Option<u64>,
    ) -> Self {
        Self {
            fresh_input: prompt_input
                .zip(cache_read)
                .and_then(|(all, cached)| all.checked_sub(cached)),
            output,
            cache_read,
            cache_write: cache_write_outside_prompt,
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "source", rename_all = "snake_case")]
enum SupplierCost {
    Unknown,
    ValidatedTariffEstimate { nano_cny: NanoCny },
    SupplierActualReceipt { nano_cny: NanoCny },
}

struct WinningAttempt<'a> {
    attempt_id: &'a str,
    target: VerifiedTarget<'a>,
}

// Internal trusted input only. No Deserialize and no live adapter: a future adapter
// must authenticate the receipt and bind it to an immutable gateway-generated attempt ID.
struct TrustedSupplierReceipt<'a> {
    attempt_id: &'a str,
    channel_id: &'a str,
    incarnation: &'a str,
    upstream_model: &'a str,
    currency: Currency,
    nano_cny: NanoCny,
}

/// Round up once to a nano-CNY as a conservative estimate, not the supplier's billing rule.
fn checked_estimate(
    terms: &Terms,
    measured: Option<MeasuredUsage>,
    chargeable_attempt: Option<bool>,
) -> Option<NanoCny> {
    use Dimension::*;
    if !terms.valid() {
        return None;
    }
    match terms {
        Terms::Free {} => Some(NanoCny(0)),
        Terms::PerRequest { amount } => Some(if chargeable_attempt? {
            *amount
        } else {
            NanoCny(0)
        }),
        Terms::PerMillionTokens { .. } => {
            let usage = measured?;
            let mut numerator = 0_u128;
            for (dim, quantity) in [
                (Input, usage.fresh_input),
                (Output, usage.output),
                (CacheRead, usage.cache_read),
                (CacheWrite, usage.cache_write),
            ] {
                let quantity = quantity?;
                if quantity != 0 {
                    let rate = terms.amount(dim)?;
                    numerator = numerator
                        .checked_add(u128::from(rate.0).checked_mul(u128::from(quantity))?)?;
                }
            }
            let nano_cny = u64::try_from(numerator.div_ceil(1_000_000)).ok()?;
            (nano_cny <= MAX_EXACT_NANO_CNY).then_some(NanoCny(nano_cny))
        }
    }
}

/// One attempt only: other attempts may be charged, so this is never the full request cost.
fn estimate_or_receipt(
    attempt: WinningAttempt<'_>,
    tariff: Option<&ConfirmedTariffV1>,
    measured: Option<MeasuredUsage>,
    chargeable_attempt: Option<bool>,
    receipt: Option<&TrustedSupplierReceipt<'_>>,
) -> SupplierCost {
    let target = attempt.target;
    if !canonical_uuid(attempt.attempt_id)
        || !canonical_uuid(target.incarnation)
        || target.channel_id.trim().is_empty()
        || target.upstream_model.trim().is_empty()
    {
        return SupplierCost::Unknown;
    }
    if let Some(verified) = receipt.filter(|r| {
        r.attempt_id == attempt.attempt_id
            && r.channel_id == target.channel_id
            && r.incarnation == target.incarnation
            && r.upstream_model == target.upstream_model
            && r.currency == Currency::Cny
            && r.nano_cny.0 <= MAX_EXACT_NANO_CNY
    }) {
        return SupplierCost::SupplierActualReceipt {
            nano_cny: verified.nano_cny,
        };
    }
    tariff
        .filter(|tariff| tariff.matches_target(&target))
        .and_then(|tariff| checked_estimate(&tariff.terms, measured, chargeable_attempt))
        .map_or(SupplierCost::Unknown, |nano_cny| {
            SupplierCost::ValidatedTariffEstimate { nano_cny }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const INCARNATION: &str = "cd8b4955-3b74-4d39-a415-9fa63f9abcb0";
    const REVISION: &str = "82c44e63-0c08-4bd6-a1ea-bab228748843";

    fn raw(terms: Value) -> Value {
        json!({
            "channel_id": "channel-id",
            "incarnation": INCARNATION,
            "upstream_model": "Upstream.1",
            "revision": REVISION,
            "currency": "cny",
            "evidence": "invoice",
            "confirmed_at": 1,
            "terms": terms,
        })
    }

    fn expected() -> VerifiedTarget<'static> {
        VerifiedTarget {
            channel_id: "channel-id",
            incarnation: INCARNATION,
            upstream_model: "Upstream.1",
            revision: REVISION,
        }
    }

    fn token(input: u64) -> Terms {
        Terms::PerMillionTokens {
            input: Some(NanoCny(input)),
            output: None,
            cache_read: None,
            cache_write: None,
        }
    }

    #[test]
    fn compares_exact_dimension_and_distinguishes_known_zero_from_missing() {
        let tariff: ConfirmedTariffV1 =
            serde_json::from_value(raw(json!({"basis":"per_million_tokens","input":0}))).unwrap();
        assert_eq!(
            tariff.compare_cny(expected(), &token(2), Dimension::Input),
            Some(Ordering::Greater)
        );
        assert_eq!(
            tariff.compare_cny(expected(), &token(0), Dimension::Input),
            Some(Ordering::Equal)
        );
        assert_eq!(
            tariff.compare_cny(expected(), &token(2), Dimension::Output),
            None
        );
        let per_request = Terms::PerRequest {
            amount: NanoCny(12),
        };
        assert_eq!(
            tariff.compare_cny(expected(), &per_request, Dimension::Request),
            None
        );
        assert_eq!(
            serde_json::to_value(&tariff).unwrap()["evidence"],
            "invoice"
        );
    }

    #[test]
    fn old_revision_or_recreated_channel_and_non_exact_model_are_not_comparable() {
        let tariff: ConfirmedTariffV1 =
            serde_json::from_value(raw(json!({"basis":"per_million_tokens","input":10}))).unwrap();
        for changed in [
            VerifiedTarget {
                channel_id: "other-channel",
                ..expected()
            },
            VerifiedTarget {
                upstream_model: "upstream.1",
                ..expected()
            },
            VerifiedTarget {
                upstream_model: "Upstream-1",
                ..expected()
            },
            VerifiedTarget {
                incarnation: REVISION,
                ..expected()
            },
            VerifiedTarget {
                revision: INCARNATION,
                ..expected()
            },
        ] {
            assert_eq!(
                tariff.compare_cny(changed, &token(5), Dimension::Input),
                None
            );
        }
    }

    #[test]
    fn refuses_noncanonical_amounts_and_incompatible_evidence() {
        for terms in [
            json!({"basis":"free","amount":1}),
            json!({"basis":"per_request","amount":1.2}),
            json!({"basis":"per_million_tokens","input":-1}),
            json!({"basis":"per_thousand_tokens","input":1}),
        ] {
            assert!(serde_json::from_value::<ConfirmedTariffV1>(raw(terms)).is_err());
        }
        let mut wrong_currency = raw(json!({"basis":"per_request","amount":1}));
        wrong_currency["currency"] = json!("usd");
        assert!(serde_json::from_value::<ConfirmedTariffV1>(wrong_currency).is_err());
        for terms in [
            json!({"basis":"per_million_tokens"}),
            json!({"basis":"per_million_tokens","input":MAX_EXACT_NANO_CNY + 1}),
            json!({"basis":"free"}),
        ] {
            let tariff: ConfirmedTariffV1 = serde_json::from_value(raw(terms)).unwrap();
            assert_eq!(
                tariff.compare_cny(expected(), &token(5), Dimension::Input),
                None
            );
        }
    }

    const ATTEMPT: &str = "f67542e8-04f3-4f75-8b68-271281aeebbd";

    fn winner() -> WinningAttempt<'static> {
        WinningAttempt {
            attempt_id: ATTEMPT,
            target: expected(),
        }
    }

    #[test]
    fn tariff_estimate_is_exact_target_and_checked_rounded_once() {
        let tariff: ConfirmedTariffV1 = serde_json::from_value(raw(json!({
            "basis": "per_million_tokens",
            "input": 4_000_000, "output": 2_500_000,
            "cache_read": 1_500_000, "cache_write": 400_000
        })))
        .unwrap();
        let measured = MeasuredUsage::openai(Some(5), Some(1), Some(2), Some(1));
        let quote = estimate_or_receipt(winner(), Some(&tariff), Some(measured), None, None);
        // 12 + 2.5 + 3 + .4, rounded once at the end.
        assert_eq!(
            serde_json::to_value(quote).unwrap(),
            json!({"source": "validated_tariff_estimate", "nano_cny": 18})
        );
        for measurement in [
            MeasuredUsage::openai(Some(5), Some(1), Some(2), None),
            MeasuredUsage::openai(Some(1), Some(1), Some(2), Some(0)),
            MeasuredUsage::openai(Some(u64::MAX), Some(1), Some(0), Some(0)),
        ] {
            assert!(matches!(
                estimate_or_receipt(winner(), Some(&tariff), Some(measurement), None, None),
                SupplierCost::Unknown
            ));
        }
        let wrong = WinningAttempt {
            target: VerifiedTarget {
                upstream_model: "upstream.1",
                ..expected()
            },
            ..winner()
        };
        assert!(matches!(
            estimate_or_receipt(wrong, Some(&tariff), Some(measured), None, None),
            SupplierCost::Unknown
        ));
    }

    #[test]
    fn missing_rates_and_charge_outcome_are_not_implicitly_free() {
        let partial = token(1_000_000);
        let nonzero_read = MeasuredUsage::openai(Some(3), Some(0), Some(1), Some(0));
        assert_eq!(checked_estimate(&partial, Some(nonzero_read), None), None);
        let zero_read = MeasuredUsage::openai(Some(3), Some(0), Some(0), Some(0));
        assert_eq!(
            checked_estimate(&partial, Some(zero_read), None),
            Some(NanoCny(3))
        );
        let per_request = Terms::PerRequest { amount: NanoCny(7) };
        assert_eq!(checked_estimate(&per_request, None, None), None);
        assert_eq!(
            checked_estimate(&per_request, None, Some(false)),
            Some(NanoCny(0))
        );
        assert_eq!(
            checked_estimate(&per_request, None, Some(true)),
            Some(NanoCny(7))
        );
        assert_eq!(
            checked_estimate(&Terms::Free {}, None, None),
            Some(NanoCny(0))
        );
    }

    #[test]
    fn only_an_authenticated_matching_attempt_receipt_is_actual() {
        let trusted = TrustedSupplierReceipt {
            attempt_id: ATTEMPT,
            channel_id: "channel-id",
            incarnation: INCARNATION,
            upstream_model: "Upstream.1",
            currency: Currency::Cny,
            nano_cny: NanoCny(9),
        };
        let actual = estimate_or_receipt(winner(), None, None, None, Some(&trusted));
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            json!({"source": "supplier_actual_receipt", "nano_cny": 9})
        );
        let other = WinningAttempt {
            attempt_id: REVISION,
            ..winner()
        };
        assert!(matches!(
            estimate_or_receipt(other, None, None, None, Some(&trusted)),
            SupplierCost::Unknown
        ));
        let invoice_tariff: ConfirmedTariffV1 =
            serde_json::from_value(raw(json!({"basis": "per_request", "amount": 7}))).unwrap();
        assert!(matches!(
            estimate_or_receipt(winner(), Some(&invoice_tariff), None, Some(true), None),
            SupplierCost::ValidatedTariffEstimate {
                nano_cny: NanoCny(7)
            }
        ));
    }
}
