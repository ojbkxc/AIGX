# A2A upstream check-in and reward capabilities

Evidence scope: [Agent2API v3.7.3](https://github.com/aimod-cc/Agent2API/releases/tag/v3.7.3), the public [plugin catalog revision 2899](https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json) observed 2026-12-19, and the pinned publisher declarations below. The catalog is mutable; the code matches the exact package ID, version and published archive SHA-256, not an account display name.

| Plugin | Ordinary daily path | Separate upstream actions |
| --- | --- | --- |
| [WorkBuddy CN 0.1.8](https://github.com/ProvidersPlugin/Agent2Providers/blob/e2792d01e4da30d711fca85241115b625bf579df/wasm/workbuddy/src/lib.rs) | Plugin daily check-in | Growth tasks and streak rewards |
| [WorkBuddy Intl 0.1.7](https://github.com/ProvidersPlugin/Agent2Providers/blob/5e6aba99bbf798d627274ec95bcecb64359a1dec/wasm/workbuddy-intl/src/lib.rs) | Host-authorized daily activity. Its generic daily check-in RPC explicitly rejects this invocation. | Conditional activity reward; no domestic growth/streak assumption |
| [CodeArts 0.1.3 source](https://github.com/ProvidersPlugin/Agent2Providers/blob/75bda7f184491455eac3e4c398aeba232ac848c9/wasm/codearts/src/lib.rs) | Daily welfare, checked against the upstream activity list | One-time onboarding gift, separate from daily welfare |
| [Raccoon 0.1.9](https://github.com/ProvidersPlugin/Agent2Providers/blob/143175fb7c1a7bdff7e8013740ff34cdb7aa0b07/wasm/raccoon/src/lib.rs) | Upstream daily check-in, provider verification may be required | Onboarding reward |
| [Loomy 0.1.3](https://github.com/ProvidersPlugin/Agent2Providers/blob/2a40ac3f3eae544d9cb0d8ba71266c23134f124b/wasm/loomy/src/lib.rs) | Upstream daily check-in | Onboarding reward |

A2A [scheduled target identities](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/checkin_schedules/target.rs) distinguish everyday check-in from limited-time activities. Its [campaign execution contract](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/billing/checkin/campaign.rs) lists candidates, respects current windows, and records campaign outcomes without updating the account's daily check-in. A generic claims flag is not evidence that any particular campaign can be queried, claimed or scheduled.

## Admin API and safety boundary

`GET /api/plugins/checkins/accounts/{id}/activity-capability` is an administrator-only local metadata read, not a provider request. It reports whether an exact source-locked package has a reviewed publisher reference. `reference:null` means unreviewed, not that the release lacks abilities. Returned evidence does not verify the publisher's signature, current installation/login, account entitlement, or runtime. This endpoint neither changes existing daily operations nor exposes a customer-facing feature.

Manual reward claims and scheduled reward claims are not implemented here. AIGX's existing read-only verification applies only to a previously indeterminate daily occurrence; do not reinterpret it as a campaign inventory. Before enabling any action, require exact supported provider/account method and action-specific authorization, separate activity identity and ledger (including per-account and campaign/window fences), unknown-outcome handling without replay, and controlled verification against original packages. Do not map a provider reward to AIGX wallet or customer quota. No original package or third-party reward was executed for this change.
