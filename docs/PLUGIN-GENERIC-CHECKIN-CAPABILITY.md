# A2A check-in and activity capability evidence contract

**Proposal only.** This does not enable a new plugin, operation, or schedule. Do not treat the [five audited releases in #123](https://github.com/ojbkxc/AIGX/pull/123) as an allowlist. Future valid A2A releases must not need an AIGX code change just to be discovered, approved, or have declared capabilities displayed. Package admission, runtime observation, and permission to dispatch are separate decisions.

## Provider declaration

A2A v3.7.3 uses the v3.4.0 [provider protocol descriptor](https://github.com/ProvidersPlugin/Agent2Providers/blob/v3.4.0/crates/provider-protocol/src/provider.rs) from the installed provider handshake/`provider.info`.

| Input | AIGX read-model behavior |
| --- | --- |
| `capabilities.checkin` | Declared direct daily RPC; not a grant to call it. |
| `checkin.daily` | Whether the provider participates in daily flows, not how. Inside a valid present `checkin` object, omitted `daily` follows the source protocol default (true); absent object is unknown unless a direct check-in bit is explicitly present. |
| `checkin.modes` | Separate ordinary check-in, keepalive, claim-only and combined activity. `daily:true` with `capabilities.checkin:false` is not permission to fall back to ordinary daily RPC. Empty modes do not negate an explicit direct check-in bit, such as CodeArts. |
| `checkin.onboarding`, `growth`, `plans` | Distinct advertised extras, independent from daily completion. `capabilities.claims:true` alone does not identify an extra, a campaign, or a supported invocation. `plans:true` does not prove a claimable campaign or set an execution window. |
| `checkin.exclude_guest` | Apply only to a verified public account view matched to this account revision/generation. A missing or stale guest state remains unknown; do not inspect credentials or infer from display name, region, or package ID. |

A malformed object remains unknown. Preserve recognized fields when an additive field or unrecognized mode appears; show the unknown mode as non-actionable without failing installation. Contradictory flags affect only the relevant UI/action, never eligibility for package admission or other providers. Treat plugin-provided descriptions as bounded plain text; no HTML, external image loads, UI script, action URLs, endpoint names or implied permissions.

## Separate evidence, applicability and authority

1. **Publisher-reference evidence** is optional context. No match means `unreviewed_release`, not unsupported. Never read reference rows in an installation, routing, check-in, OAuth, or credential gate.
2. **Observed runtime declaration** comes from an already approved isolated package during install/refresh, not from an unapproved discovery entry. Observe only `provider.info` or the equivalent initialization metadata in a bounded, accountless lane (no network, filesystem reads, secrets, account store, clock side effects or mutation; failures degrade evidence to unknown). Normalize the fields above from the observed response. Cache by approved source/installation ID, archive and module digests, actual provider ID and runner generation. Validate that the response ID is an approved provider in that installation. A multi-provider package is not one capability namespace. Discard pending results on disable/upgrade/revoke/drain or on version, package, provider or generation mismatch; never copy evidence to the new installation without a new metadata observation. Bind any account overlay by stable account ID, revision, generation and authorization state.
3. **Account applicability** is separate: `not_observed`, `declared`, `explicitly_not_supported`, `account_excluded`, or `stale` (specific to the named operation). Include separate ready/disabled and declaration-source fields. Admin GET uses only the snapshot, no guest execution or calls to vendor. The existing manually recorded boolean observation may be labelled as admin-supplied metadata for older installs; it must never manufacture runtime evidence.
4. **Action readiness** is a different field, default off. Even a proven declaration is not proof that AIGX has an implementation or that a live account is entitled. Any future action needs a supported method/schema, purpose-specific admin authorization, the current exact approved runtime and account, current host policy, and explicit enablement. Operator scheduling is a separate opt-in. Do not dispatch raw caller-selected plugin methods through this surface.

## AIGX gaps at proposal time and follow-up gate

**Implementation update (v1.0.249):** `src/plugin_runtime/provider_checkin_evidence.rs` now parses these descriptors from a scoped read-only report, and `provider_checkin_evidence_tests.rs` exercises that implementation. This does not supply a production observer, persistence path, dispatch grant, or reward claim. The paragraph below describes the original proposal baseline.

The current runner descriptor carries plugin ID, version, generation, family and health. It does not carry `ProviderInfo.checkin`. The existing admin read model stores the coarse declared check-in/claims bits; AIGX uses `claim.status` for manual reconciliation of an existing attempt and, when explicitly enabled, a [single preflight for a missed daily slot](a2a-checkin-parity.md). Neither path inventories rewards. The generic WASM method guard alone is not a zero-host observation contract or action authorization. First prove bounded observation and safe binding with synthetic providers after the package admission lane supplies exact approved runtime identity.

For a later independent activity action: require a normalized upstream activity ID and window/status evidence, per-account/action idempotency, an independent ledger and explicit manual/scheduled policy. A2A v3.7.3 separates [daily and campaign target identities](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/checkin_schedules/target.rs) and does not mark the daily slot when a [campaign](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/billing/checkin/campaign.rs) completes. Unknown completion must never cause automatic replay. Do not access real provider accounts or wire campaigns under the existing daily-claim ability; no customer quota or billing changes.

## Acceptance with fixtures

- An approved synthetic package with a never-before-seen ID and version advertises direct daily plus onboarding. Both declarations appear without a table change, but no reward, schedule, or vendor call is open by default. An unapproved or unsupported-runtime package cannot publish runtime evidence.
- A second package advertises `daily:true`, modes keepalive/claim/full, and explicitly no direct daily RPC. It is not disabled just for its name and never gets a generic daily execute button. A CodeArts-shaped fixture (direct daily + onboarding, empty modes) has two distinct descriptions.
- One release provides two IDs with different capabilities; one account is excluded by a verified public guest flag, and an unrelated account/provider remains unchanged. Offline capability lookup makes no account/guest calls.
- Missing object, explicit false, generic claims only, malformed booleans, unknown modes, a denied host request, oversized metadata, and a mismatched provider ID each avoid granting a call; an unknown mode leaves understood fields available.
- Observe version A, approve and enable unseen version B with a different archive digest, then release a late A observation. B can publish its own evidence; A cannot overwrite it or affect another account. Disable/revoke/rollback must not restore stale allowances. Verify anonymous and ordinary users cannot access the admin metadata API.
