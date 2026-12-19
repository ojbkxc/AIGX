# Internal read-only provider check-in observations

The evidence verifier is not a provider execution path. It is wired to synthetic signed observer fixtures only. The existing admin references and check-in schedule remain unchanged.

## Evidence contract

- The observer is provisioned by the **host**, never given a key by the plugin. An internal ticket ties a fresh nonzero nonce and fixed 30-second deadline to the currently active approved source, installation, exact package ID/version, archive and module digests, provider ID, tenant/account and revisions, account generation, and runner generation. No credentials are present.
- Accept only a bounded report signed by the currently trusted observer key over the exact bytes with a domain separator. The host's current revisions, active authority, and pins must still equal the issued ticket. The ticket is consumed on either success or refusal. Reports claiming any host-call attempt or a non-accountless observation are rejected.
- Verify the report and matching scope **before** normalizing its provider descriptor. Only the published A2A provider-info v3.4.0 semantics used by A2A v3.7.3 are presently understood. Unknown protocol stays unknown and is not an installation block.
- Return only typed declarations: direct check-in RPC claim bit, daily participation, recognized daily activity modes, and separate generic-claim, onboarding, growth and plans indicators. Unknown modes passively preserve recognized state; malformed or oversized known fields fail closed. No actions, URLs, free text, credentials, schedule flags, or customer credits are returned by the verifier.
- The WorkBuddy Intl fixture has daily participation and host-controlled keepalive/claim/full metadata but explicitly no ordinary direct daily RPC. A generic claims bit still does not identify a reward or authorization. A completely unseen package that speaks the supported descriptor can provide evidence without a package table entry.

## Production integration blocker

There is currently no trusted isolated A2A Wasm metadata observer that verifies the approved original module, holds a host-owned short-lived ticket, records host-attempt counts, and attests the exact current account/provider/runner pins without accessing the live provider. The standard serving runner's host bridge and an admin assertion are not substitutes. Magpie's separate identity envelope is not reusable as proof of A2A check-in capabilities.

Before making this available on the admin surface, implement and independently verify a metadata-only isolated launcher (no filesystem, network, credentials or account access), provision host-only signing trust, supply strong nonces and current lifecycle revisions, and atomically discard late evidence when the installation, account or runner changes. Read paths should load only the normalized immutable snapshot. This does not prove an account's current vendor eligibility, enable rewards or establish a policy for scheduling host-controlled activity. No real provider call is authorized by the evidence itself.
