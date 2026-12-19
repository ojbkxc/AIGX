//! Synthetic contract coverage only. The captured metadata envelope is a fixture,
//! not an implemented worker protocol. It cannot invoke a guest or grant a call.

use super::{
    install_approved_runner, ApprovedRunnerInstall, ArtifactSource, DenyHost, InstalledRunner,
    PermissionPolicy, PluginFamily, RunnerRegistry,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Arc;

const MAX_METADATA: usize = 64 * 1024;
const MAX_MODES: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Protocol {
    A2aDescriptor340,
    Unknown,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Mode {
    Checkin,
    Keepalive,
    Claim,
    Full,
}

#[derive(Debug, PartialEq, Eq)]
struct Declaration {
    participates_daily: Option<bool>,
    direct_daily_claim: Option<bool>,
    generic_claims: Option<bool>,
    modes: BTreeSet<Mode>,
    unknown_mode: bool,
    onboarding: Option<bool>,
    growth: Option<bool>,
    plans: Option<bool>,
    exclude_guest: Option<bool>,
}

#[derive(Debug, PartialEq, Eq)]
enum Refusal {
    ApprovalChanged,
    UnsupportedProtocol,
    InvalidPayload,
    ProviderMismatch,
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
    // A2A provider-protocol v3.4.0 default applies only if this object exists.
    #[serde(default = "yes")]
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

fn yes() -> bool {
    true
}

// Simulates fields populated by the approved-only host, outside guest JSON.
// Real transport still has to establish this provenance and reject host calls.
struct Captured<'a> {
    install: &'a InstalledRunner,
    provider: &'a str,
    protocol: Protocol,
    payload: &'a [u8],
}

fn observe(
    registry: &RunnerRegistry,
    approval: &InstalledRunner,
    expected_provider: &str,
    capture: Captured<'_>,
) -> Result<Declaration, Refusal> {
    if capture.protocol != Protocol::A2aDescriptor340 {
        return Err(Refusal::UnsupportedProtocol);
    }
    if capture.install != approval || !approval.family.is_wasm_provider() || !approval.activated {
        return Err(Refusal::ApprovalChanged);
    }
    let lease = registry
        .acquire(&approval.plugin_id)
        .map_err(|_| Refusal::ApprovalChanged)?;
    if lease.version() != approval.version
        || lease.generation() != approval.generation
        || lease.package_digest().as_deref() != Some(approval.package_digest.as_str())
        || lease.family() != approval.family
        || !lease.isolated_process()
    {
        return Err(Refusal::ApprovalChanged);
    }
    if capture.provider != expected_provider {
        return Err(Refusal::ProviderMismatch);
    }
    if capture.payload.len() > MAX_METADATA {
        return Err(Refusal::InvalidPayload);
    }
    let wire: Wire =
        serde_json::from_slice(capture.payload).map_err(|_| Refusal::InvalidPayload)?;
    if wire.id != expected_provider {
        return Err(Refusal::ProviderMismatch);
    }
    let direct = wire.capabilities.as_ref().and_then(|c| c.checkin);
    let claims = wire.capabilities.as_ref().and_then(|c| c.claims);
    let mut result = Declaration {
        participates_daily: direct,
        direct_daily_claim: direct,
        generic_claims: claims,
        modes: BTreeSet::new(),
        unknown_mode: false,
        onboarding: None,
        growth: None,
        plans: None,
        exclude_guest: None,
    };
    if let Some(checkin) = wire.checkin {
        if checkin.modes.len() > MAX_MODES || checkin.modes.iter().any(|mode| mode.len() > 64) {
            return Err(Refusal::InvalidPayload);
        }
        result.participates_daily = Some(checkin.daily);
        result.onboarding = Some(checkin.onboarding);
        result.growth = Some(checkin.growth);
        result.plans = Some(checkin.plans);
        result.exclude_guest = Some(checkin.exclude_guest);
        for value in checkin.modes {
            let mode = match value.as_str() {
                "checkin" => Mode::Checkin,
                "keepalive" => Mode::Keepalive,
                "claim" => Mode::Claim,
                "full" => Mode::Full,
                _ => {
                    result.unknown_mode = true;
                    continue;
                }
            };
            result.modes.insert(mode);
        }
    }
    Ok(result)
}

fn fixture(registry: &RunnerRegistry, version: &str, generation: u64) -> InstalledRunner {
    let archive = b"synthetic approved package bytes".to_vec();
    let module = b"\0asm\x01\0\0\0".to_vec();
    let family = PluginFamily::AgentWasm;
    install_approved_runner(
        registry,
        ApprovedRunnerInstall {
            plugin_id: "unlisted-fixture-package".into(),
            version: version.into(),
            generation,
            family,
            archive_sha256: hex::encode(Sha256::digest(&archive)),
            module_sha256: hex::encode(Sha256::digest(&module)),
            policy: PermissionPolicy::empty(family),
            archive: ArtifactSource::Bytes(archive),
            module: ArtifactSource::Bytes(module),
            bridge: Arc::new(DenyHost),
        },
        true,
    )
    .unwrap()
}

fn capture<'a>(install: &'a InstalledRunner, provider: &'a str, payload: &'a [u8]) -> Captured<'a> {
    Captured {
        install,
        provider,
        protocol: Protocol::A2aDescriptor340,
        payload,
    }
}

#[test]
fn unseen_package_and_native_provider_ids_need_no_reference_table() {
    let registry = RunnerRegistry::new();
    let install = fixture(&registry, "9.8.7", 1);
    let payload = br#"{"id":"provider-a","capabilities":{"checkin":true,"claims":true},
        "checkin":{"onboarding":true,"modes":[]},"future_field":{"action":"ignore"}}"#;
    let first = observe(
        &registry,
        &install,
        "provider-a",
        capture(&install, "provider-a", payload),
    )
    .unwrap();
    assert_eq!(first.participates_daily, Some(true));
    assert_eq!(first.direct_daily_claim, Some(true));
    assert_eq!(first.onboarding, Some(true));

    let payload = br#"{"id":"provider-b","capabilities":{"checkin":false,"claims":true},
        "checkin":{"daily":true,"modes":["keepalive","claim","full","unknown_mode"]}}"#;
    let second = observe(
        &registry,
        &install,
        "provider-b",
        capture(&install, "provider-b", payload),
    )
    .unwrap();
    assert_eq!(second.participates_daily, Some(true));
    assert_eq!(second.direct_daily_claim, Some(false));
    assert_eq!(
        second.modes,
        BTreeSet::from([Mode::Keepalive, Mode::Claim, Mode::Full])
    );
    assert!(second.unknown_mode);
    assert_eq!(
        observe(
            &registry,
            &install,
            "provider-a",
            capture(&install, "provider-a", payload)
        ),
        Err(Refusal::ProviderMismatch)
    );
}

#[test]
fn missing_claims_only_malformed_and_unknown_protocol_stay_passive() {
    let registry = RunnerRegistry::new();
    let install = fixture(&registry, "8.2.0", 1);
    let get = |payload: &[u8]| {
        observe(
            &registry,
            &install,
            "provider",
            capture(&install, "provider", payload),
        )
    };
    let legacy = get(br#"{"id":"provider","capabilities":{"claims":true}}"#).unwrap();
    assert_eq!(legacy.generic_claims, Some(true));
    assert_eq!(legacy.participates_daily, None);
    assert_eq!(legacy.plans, None);
    let explicit =
        get(br#"{"id":"provider","checkin":{"daily":false,"plans":true,"exclude_guest":true}}"#)
            .unwrap();
    assert_eq!(explicit.participates_daily, Some(false));
    assert_eq!(explicit.plans, Some(true));
    assert_eq!(explicit.exclude_guest, Some(true));
    assert_eq!(
        get(br#"{"id":"provider","checkin":{"daily":"true"}}"#),
        Err(Refusal::InvalidPayload)
    );
    assert_eq!(
        get(br#"{"id":"provider","checkin":{"daily":false,"daily":true}}"#),
        Err(Refusal::InvalidPayload)
    );
    assert_eq!(
        get(&vec![b' '; MAX_METADATA + 1]),
        Err(Refusal::InvalidPayload)
    );
    let mut unknown = capture(&install, "provider", br#"{"id":"provider"}"#);
    unknown.protocol = Protocol::Unknown;
    assert_eq!(
        observe(&registry, &install, "provider", unknown),
        Err(Refusal::UnsupportedProtocol)
    );
}

#[test]
fn same_bytes_new_generation_and_wrong_module_or_disabled_runner_reject_stale_evidence() {
    let registry = RunnerRegistry::new();
    let first = fixture(&registry, "4.3.2", 1);
    let next = fixture(&registry, "4.3.2", 2);
    let payload = br#"{"id":"provider","checkin":{"daily":false,"growth":true}}"#;
    assert_eq!(
        observe(
            &registry,
            &first,
            "provider",
            capture(&first, "provider", payload)
        ),
        Err(Refusal::ApprovalChanged)
    );
    assert_eq!(
        observe(
            &registry,
            &next,
            "provider",
            capture(&first, "provider", payload)
        ),
        Err(Refusal::ApprovalChanged)
    );
    let mut wrong_module = next.clone();
    wrong_module.module_digest = "0".repeat(64);
    assert_eq!(
        observe(
            &registry,
            &next,
            "provider",
            capture(&wrong_module, "provider", payload)
        ),
        Err(Refusal::ApprovalChanged)
    );
    let mut wrong_archive = next.clone();
    wrong_archive.package_digest = "f".repeat(64);
    assert_eq!(
        observe(
            &registry,
            &wrong_archive,
            "provider",
            capture(&wrong_archive, "provider", payload)
        ),
        Err(Refusal::ApprovalChanged)
    );
    let current = observe(
        &registry,
        &next,
        "provider",
        capture(&next, "provider", payload),
    )
    .unwrap();
    assert_eq!(current.growth, Some(true));
    assert_eq!(current.participates_daily, Some(false));
    registry.disable(&next.plugin_id).unwrap();
    assert_eq!(
        observe(
            &registry,
            &next,
            "provider",
            capture(&next, "provider", payload)
        ),
        Err(Refusal::ApprovalChanged)
    );
}
