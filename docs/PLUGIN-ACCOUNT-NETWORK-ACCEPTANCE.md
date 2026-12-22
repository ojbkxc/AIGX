# Plugin account network acceptance boundary

The existing **Routing & network → Network proxies** page manages the AIGX
proxy pool. Retired account-pool behavior is not an implementation of the
current plugin-account transport.

As of the account menu audit:

- `src/proxy_pool/mod.rs` resolves administrator-managed `pool:<id>` entries
  and rejects disabled/missing entries. Its legacy resolver also accepts raw
  URLs, which must not be accepted as account/plugin input.
- `src/plugin_runtime/transport.rs` emits a null proxy parameter. Native
  `ProviderHost` HTTP and other mediated network calls use independent clients;
  CodeArts has its own explicitly direct client. An authenticated external
  runtime connection is not evidence of its upstream network route.
- `src/egress/mod.rs` converts SOCKS5 to SOCKS5h. That behavior is unsuitable as
  an implicit implementation of the plugin runtime's approved-domain and
  public-address checks because the proxy resolves destination names.
- A proxy pool connectivity test verifies only the selected proxy and probe
  destination, not a login, credential check, balance query, renewal, or model
  request.

Do not display an account proxy as active or return a successful binding based
only on metadata, a proxy connectivity test, or an external runner's assertion.
The current runtime does not attest that all relevant network paths use the
approved fixed organizational egress. Do not silently fall back to another
proxy or direct connection. No account-level proxy binding is enabled by the
account menu changes.

Before enabling fixed organizational egress, require an authorized managed
pool reference, audited policy changes, consistent enforcement within the
native network host including login and credential maintenance, permission and
public-target checks at connection time, TLS hostname validation, redirects
denied or revalidated, and explicit rejection of execution paths which cannot
enforce the policy. Use isolated local transport tests to verify the pinned
target and no direct fallback on deleted/disabled/failed proxy. Existing account
limits must continue to apply; no automatic egress rotation or retry after
upstream rate-limit errors.
