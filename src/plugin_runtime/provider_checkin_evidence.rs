//! Admission for an internal read-only provider declaration. No producer,
//! storage, HTTP route, runtime grant, or account action is installed here.

use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub(super) const DOMAIN: &[u8] = b"aigx-provider-checkin-observation-v1\0";
const MAX_REPORT_BYTES: usize = 64 * 1024;
const MAX_DESCRIPTOR_BYTES: usize = 40 * 1024;
const MAX_MODES: usize = 16;
const TTL_MS: i64 = 30_000;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Scope {
    pub(super) source_id: String,
    pub(super) source_revision: u64,
    pub(super) source_catalog_sha256: String,
    pub(super) install_id: String,
    pub(super) install_revision: u64,
    pub(super) package_id: String,
    pub(super) package_version: String,
    pub(super) archive_sha256: String,
    pub(super) module_sha256: String,
    pub(super) provider_id: String,
    pub(super) tenant_id: String,
    pub(super) account_id: String,
    pub(super) account_revision: u64,
    pub(super) account_generation: u64,
    pub(super) runner_generation: u64,
}

/// Provided by the trusted host, not inferred from bytes in the guest report.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Trust {
    pub(super) observer_key: [u8; 32],
    pub(super) observer_revision: u64,
    pub(super) scope: Scope,
    pub(super) active: bool,
}

pub(super) struct PendingObservation {
    issued: Trust,
    nonce: [u8; 16],
    issued_utc_ms: i64,
    expires_utc_ms: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Report {
    schema: u8,
    provider_protocol: String,
    observer_revision: u64,
    nonce: [u8; 16],
    scope: Scope,
    accountless: bool,
    host_calls_attempted: u32,
    provider_info_json: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Refusal {
    StaleAuthority,
    Unauthenticated,
    InvalidReport,
    ScopeMismatch,
    UnsafeObservation,
    UnsupportedProtocol,
    InvalidDescriptor,
}

#[derive(Deserialize)]
struct Wire {
    id: String,
    capabilities: Option<Capabilities>,
    checkin: Option<Checkin>,
}

#[derive(Deserialize)]
struct Capabilities {
    checkin: Option<bool>,
    claims: Option<bool>,
}

#[derive(Deserialize)]
struct Checkin {
    // Published A2A provider protocol v3.4.0 defaults only within a present
    // CheckinInfo object, not in a legacy descriptor missing it altogether.
    #[serde(default = "default_daily")]
    daily: bool,
    #[serde(default)]
    modes: Vec<String>,
    #[serde(default)]
    onboarding: bool,
    #[serde(default)]
    growth: bool,
    #[serde(default)]
    plans: bool,
    #[serde(default)]
    exclude_guest: bool,
}

fn default_daily() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    Checkin,
    Keepalive,
    Claim,
    Full,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct VerifiedDeclaration {
    scope: Scope,
    #[serde(flatten)]
    descriptor: Declaration,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Declaration {
    provider_daily_participation: Option<bool>,
    direct_daily_rpc_declared: Option<bool>,
    generic_claims_declared: Option<bool>,
    modes: BTreeSet<Mode>,
    has_unknown_mode: bool,
    onboarding: Option<bool>,
    growth: Option<bool>,
    activity_plans: Option<bool>,
    exclude_guest: Option<bool>,
}

fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

fn identity(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}

impl Scope {
    fn valid(&self) -> bool {
        [
            self.source_catalog_sha256.as_str(),
            self.archive_sha256.as_str(),
            self.module_sha256.as_str(),
        ]
        .into_iter()
        .all(digest)
            && [
                self.source_id.as_str(),
                self.install_id.as_str(),
                self.package_id.as_str(),
                self.package_version.as_str(),
                self.provider_id.as_str(),
                self.tenant_id.as_str(),
                self.account_id.as_str(),
            ]
            .into_iter()
            .all(identity)
            && [
                self.source_revision,
                self.install_revision,
                self.account_revision,
                self.account_generation,
                self.runner_generation,
            ]
            .into_iter()
            .all(|revision| revision != 0)
    }
}

impl PendingObservation {
    pub(super) fn new(issued: Trust, nonce: [u8; 16], issued_utc_ms: i64) -> Result<Self, Refusal> {
        if !issued.active || !issued.scope.valid() || issued.observer_revision == 0 {
            return Err(Refusal::StaleAuthority);
        }
        if nonce == [0; 16] || issued_utc_ms <= 0 {
            return Err(Refusal::InvalidReport);
        }
        let expires_utc_ms = issued_utc_ms
            .checked_add(TTL_MS)
            .ok_or(Refusal::InvalidReport)?;
        Ok(Self {
            issued,
            nonce,
            issued_utc_ms,
            expires_utc_ms,
        })
    }

    /// Consumes the issued challenge even on refusal. Caller must generate a
    /// fresh nonce, enforce a short deadline, and supply current host trust.
    pub(super) fn verify(
        self,
        current: &Trust,
        now_utc_ms: i64,
        payload: &[u8],
        signature: &[u8],
    ) -> Result<VerifiedDeclaration, Refusal> {
        if !current.active
            || now_utc_ms < self.issued_utc_ms
            || now_utc_ms >= self.expires_utc_ms
            || &self.issued != current
        {
            return Err(Refusal::StaleAuthority);
        }
        if payload.len() > MAX_REPORT_BYTES || !payload.starts_with(b"{") || signature.len() != 64 {
            return Err(Refusal::InvalidReport);
        }
        let mut message = Vec::with_capacity(DOMAIN.len() + payload.len());
        message.extend_from_slice(DOMAIN);
        message.extend_from_slice(payload);
        UnparsedPublicKey::new(&ED25519, current.observer_key)
            .verify(&message, signature)
            .map_err(|_| Refusal::Unauthenticated)?;
        let report: Report = serde_json::from_slice(payload).map_err(|_| Refusal::InvalidReport)?;
        if report.schema != 1 || report.provider_protocol != "a2a-provider-info-v3.4.0" {
            return Err(Refusal::UnsupportedProtocol);
        }
        if report.nonce != self.nonce
            || report.scope != current.scope
            || report.observer_revision != current.observer_revision
        {
            return Err(Refusal::ScopeMismatch);
        }
        if !report.accountless || report.host_calls_attempted != 0 {
            return Err(Refusal::UnsafeObservation);
        }
        let descriptor = parse(&report.provider_info_json, &current.scope.provider_id)?;
        Ok(VerifiedDeclaration {
            scope: report.scope,
            descriptor,
        })
    }
}

fn parse(raw: &str, provider_id: &str) -> Result<Declaration, Refusal> {
    if raw.len() > MAX_DESCRIPTOR_BYTES || !raw.trim_start().starts_with('{') {
        return Err(Refusal::InvalidDescriptor);
    }
    let shape: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| Refusal::InvalidDescriptor)?;
    if ["capabilities", "checkin"].into_iter().any(|key| {
        shape
            .get(key)
            .is_some_and(|value| !value.is_null() && !value.is_object())
    }) {
        return Err(Refusal::InvalidDescriptor);
    }
    // Deserialize fields directly to detect duplicate known keys. Additive
    // presentation fields are ignored and never serialized in the result.
    let wire: Wire = serde_json::from_str(raw).map_err(|_| Refusal::InvalidDescriptor)?;
    if wire.id != provider_id {
        return Err(Refusal::ScopeMismatch);
    }
    let mut declaration = Declaration {
        provider_daily_participation: wire.capabilities.as_ref().and_then(|c| c.checkin),
        direct_daily_rpc_declared: wire.capabilities.as_ref().and_then(|c| c.checkin),
        generic_claims_declared: wire.capabilities.as_ref().and_then(|c| c.claims),
        modes: BTreeSet::new(),
        has_unknown_mode: false,
        onboarding: None,
        growth: None,
        activity_plans: None,
        exclude_guest: None,
    };
    if let Some(checkin) = wire.checkin {
        if checkin.modes.len() > MAX_MODES || checkin.modes.iter().any(|mode| mode.len() > 64) {
            return Err(Refusal::InvalidDescriptor);
        }
        declaration.provider_daily_participation = Some(checkin.daily);
        declaration.onboarding = Some(checkin.onboarding);
        declaration.growth = Some(checkin.growth);
        declaration.activity_plans = Some(checkin.plans);
        declaration.exclude_guest = Some(checkin.exclude_guest);
        for mode in checkin.modes {
            let known = match mode.as_str() {
                "checkin" => Mode::Checkin,
                "keepalive" => Mode::Keepalive,
                "claim" => Mode::Claim,
                "full" => Mode::Full,
                _ => {
                    declaration.has_unknown_mode = true;
                    continue;
                }
            };
            declaration.modes.insert(known);
        }
    }
    Ok(declaration)
}

#[cfg(test)]
#[path = "provider_checkin_evidence_tests.rs"]
mod tests;
