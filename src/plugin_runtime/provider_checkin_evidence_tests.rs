use super::*;
use ring::signature::{Ed25519KeyPair, KeyPair};

const NOW: i64 = 1_800_000_000_000;
const NONCE: [u8; 16] = [7; 16];

fn fixture() -> (Trust, Ed25519KeyPair, Report) {
    let signer = Ed25519KeyPair::from_seed_unchecked(&[22; 32]).unwrap();
    // Package ID, release and ZIP digest are the publisher reference. All
    // signing, source custody, module, install, account and guest data below
    // are synthetic; this is not evidence from that publisher's runtime.
    let scope = Scope {
        source_id: "source-fixture".into(),
        source_revision: 2,
        source_catalog_sha256: "01".repeat(32),
        install_id: "install-fixture".into(),
        install_revision: 8,
        package_id: "agent2api-wasm-workbuddy-intl".into(),
        package_version: "0.1.7".into(),
        archive_sha256: "ae2dbe176884f399f33ee29710b753d49755015a27ad91a7ad6652120ec0b7e9".into(),
        module_sha256: "02".repeat(32),
        provider_id: "workbuddy-intl".into(),
        tenant_id: "tenant-fixture".into(),
        account_id: "account-fixture".into(),
        account_revision: 6,
        account_generation: 3,
        runner_generation: 9,
    };
    let trust = Trust {
        observer_key: signer.public_key().as_ref().try_into().unwrap(),
        observer_revision: 4,
        scope: scope.clone(),
        active: true,
    };
    let report = Report {
        schema: 1,
        provider_protocol: "a2a-provider-info-v3.4.0".into(),
        observer_revision: trust.observer_revision,
        nonce: NONCE,
        scope,
        accountless: true,
        host_calls_attempted: 0,
        provider_info_json:
            r#"{"id":"workbuddy-intl","capabilities":{"checkin":false,"claims":true},
            "checkin":{"daily":true,"modes":["keepalive","claim","full","unknown"],
            "growth":false,"onboarding":false,"plans":false,"description":"not-exposed"}}"#
                .into(),
    };
    (trust, signer, report)
}

fn verify(
    issued: &Trust,
    current: &Trust,
    signer: &Ed25519KeyPair,
    report: &Report,
    at: i64,
) -> Result<VerifiedDeclaration, Refusal> {
    let payload = serde_json::to_vec(report).unwrap();
    let signature = signer.sign(&[DOMAIN, &payload].concat());
    PendingObservation::new(issued.clone(), NONCE, NOW)?.verify(
        current,
        at,
        &payload,
        signature.as_ref(),
    )
}

#[test]
fn trusted_exact_workbuddy_intl_observation_separates_daily_from_direct_rpc() {
    let (trust, signer, report) = fixture();
    let view = verify(&trust, &trust, &signer, &report, NOW).unwrap();
    assert_eq!(view.scope, trust.scope);
    assert_eq!(view.descriptor.provider_daily_participation, Some(true));
    assert_eq!(view.descriptor.direct_daily_rpc_declared, Some(false));
    assert_eq!(view.descriptor.generic_claims_declared, Some(true));
    assert_eq!(view.descriptor.activity_plans, Some(false));
    assert_eq!(
        view.descriptor.modes,
        BTreeSet::from([Mode::Keepalive, Mode::Claim, Mode::Full])
    );
    assert!(view.descriptor.has_unknown_mode);
    let json = serde_json::to_string(&view).unwrap();
    assert!(!json.contains("not-exposed"));
    assert!(!json.contains("authorized"));
}

#[test]
fn unknown_future_release_supported_by_same_descriptor_without_allowlist() {
    let (mut trust, signer, mut report) = fixture();
    trust.scope.package_id = "unknown-future-agent".into();
    trust.scope.package_version = "9.8.7".into();
    trust.scope.archive_sha256 = "34".repeat(32);
    trust.scope.provider_id = "separate-provider-id".into();
    report.scope = trust.scope.clone();
    report.provider_info_json = r#"{"id":"separate-provider-id","capabilities":{"checkin":true},
            "checkin":{"onboarding":true,"growth":true,"plans":true}}"#
        .into();
    let view = verify(&trust, &trust, &signer, &report, NOW).unwrap();
    assert_eq!(view.descriptor.provider_daily_participation, Some(true));
    assert_eq!(view.descriptor.direct_daily_rpc_declared, Some(true));
    assert_eq!(view.descriptor.onboarding, Some(true));
    assert_eq!(view.descriptor.growth, Some(true));
    assert_eq!(view.descriptor.activity_plans, Some(true));
    assert!(view.descriptor.modes.is_empty());
}

#[test]
fn explicit_daily_opt_out_and_guest_exclusion_remain_declarations() {
    let (trust, signer, mut report) = fixture();
    report.provider_info_json =
        r#"{"id":"workbuddy-intl","checkin":{"daily":false,"plans":true,"exclude_guest":true}}"#
            .into();
    let view = verify(&trust, &trust, &signer, &report, NOW).unwrap();
    assert_eq!(view.descriptor.provider_daily_participation, Some(false));
    assert_eq!(view.descriptor.direct_daily_rpc_declared, None);
    assert_eq!(view.descriptor.activity_plans, Some(true));
    assert_eq!(view.descriptor.exclude_guest, Some(true));
}

#[test]
fn exact_generation_package_account_tenant_and_nonce_cannot_be_substituted() {
    let (trust, signer, mut report) = fixture();
    let changes: [fn(&mut Scope); 14] = [
        |pin| pin.source_revision += 1,
        |pin| pin.package_id = "different-package".into(),
        |pin| pin.provider_id = "other-provider".into(),
        |pin| pin.source_catalog_sha256 = "78".repeat(32),
        |pin| pin.install_id = "other-install".into(),
        |pin| pin.install_revision += 1,
        |pin| pin.package_version = "other-release".into(),
        |pin| pin.archive_sha256 = "67".repeat(32),
        |pin| pin.module_sha256 = "ab".repeat(32),
        |pin| pin.account_id = "other-account".into(),
        |pin| pin.account_revision += 1,
        |pin| pin.account_generation += 1,
        |pin| pin.tenant_id = "other-tenant".into(),
        |pin| pin.runner_generation += 1,
    ];
    for change in changes {
        report.scope = trust.scope.clone();
        change(&mut report.scope);
        assert_eq!(
            verify(&trust, &trust, &signer, &report, NOW),
            Err(Refusal::ScopeMismatch)
        );
    }
    report.scope = trust.scope.clone();
    report.nonce = [8; 16];
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::ScopeMismatch)
    );
    report.nonce = NONCE;
    report.provider_info_json = r#"{"id":"another-provider-in-same-package"}"#.into();
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::ScopeMismatch)
    );
}

#[test]
fn stale_trust_unauthenticated_and_non_metadata_probes_cannot_yield_evidence() {
    let (trust, signer, mut report) = fixture();
    let forged = Ed25519KeyPair::from_seed_unchecked(&[19; 32]).unwrap();
    assert_eq!(
        verify(&trust, &trust, &forged, &report, NOW),
        Err(Refusal::Unauthenticated)
    );
    let mut rotated = trust.clone();
    rotated.observer_key = forged.public_key().as_ref().try_into().unwrap();
    rotated.observer_revision += 1;
    assert_eq!(
        verify(&trust, &rotated, &signer, &report, NOW),
        Err(Refusal::StaleAuthority)
    );
    let mut revoked = trust.clone();
    revoked.active = false;
    assert_eq!(
        verify(&trust, &revoked, &signer, &report, NOW),
        Err(Refusal::StaleAuthority)
    );
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW + TTL_MS),
        Err(Refusal::StaleAuthority)
    );
    report.host_calls_attempted = 1;
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::UnsafeObservation)
    );
    report.host_calls_attempted = 0;
    report.accountless = false;
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::UnsafeObservation)
    );
}

#[test]
fn claims_only_unknown_protocol_malformed_and_overlong_metadata_stay_passive() {
    let (trust, signer, mut report) = fixture();
    report.provider_info_json = r#"{"id":"workbuddy-intl","capabilities":{"claims":true}}"#.into();
    let view = verify(&trust, &trust, &signer, &report, NOW).unwrap();
    assert_eq!(view.descriptor.provider_daily_participation, None);
    assert_eq!(view.descriptor.activity_plans, None);
    for bad in [
        r#"{"id":"workbuddy-intl","checkin":{"daily":false,"daily":true}}"#,
        r#"{"id":"workbuddy-intl","checkin":{"daily":"true"}}"#,
        r#"{"id":"workbuddy-intl","capabilities":[true,true]}"#,
    ] {
        report.provider_info_json = bad.into();
        assert_eq!(
            verify(&trust, &trust, &signer, &report, NOW),
            Err(Refusal::InvalidDescriptor)
        );
    }
    report.provider_info_json = " ".repeat(MAX_DESCRIPTOR_BYTES + 1);
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::InvalidDescriptor)
    );
    report.provider_info_json = " ".repeat(MAX_REPORT_BYTES + 1);
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::InvalidReport)
    );
    report.provider_info_json = r#"{"id":"workbuddy-intl"}"#.into();
    report.provider_protocol = "unknown".into();
    assert_eq!(
        verify(&trust, &trust, &signer, &report, NOW),
        Err(Refusal::UnsupportedProtocol)
    );
}
