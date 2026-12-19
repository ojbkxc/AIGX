# Experimental alias-scoped route ID

This patch owns only the wire codec in `src/bridge/plugin_alias_route_id.rs`,
its module declaration in `src/bridge/mod.rs`, this contract, and the
non-default Cargo feature `experimental-plugin-alias-route-id`. Tests compile
it automatically; enabling the feature alone creates no configuration flag,
route, writer, logs, network call, or release behavior. The current gateway
continues to use `plugin-route:` IDs and existing exact global rechecks.

`pr2:<boot v4 UUID>:<positive alias epoch>:<base64url UTF-8 alias without padding>:<account v4 UUID>`

Boot and account use canonical lowercase RFC4122 v4 form. Alias is nonempty, at
most 128 bytes, trimmed without controls, and ASCII-lowercased exactly as AIGX
lookup (Unicode is not case-folded). Noncanonical IDs are refused, never
normalized at decode. Alias encoding preserves separators inside model names.
Epoch is positive canonical decimal, at most unsigned 64-bit. Restart changes
boot namespace, and one account can share the same epoch among aliases without
a collision. This is a versioned identity, not a signature, capability, or
authorization decision; do not take it from a customer request as proof.

## Before a dispatch rollout

- **Registry/publication:** keep the typed ID with the trusted plan and a
  separately allocated, non-reused per-alias authority epoch. Under the same
  writer fence, compare exact old/new durable plans and publish a single
  immutable view; close affected aliases before commit, expose replacement
  only after durable confirmation. Include the existing #145 catalogue
  credential-generation guard in the same SQLite transaction as its write.
- **Dispatch/runtime:** check the requested canonical alias against the
  selected trusted plan's boot/epoch/account. Also recheck the exact immutable
  source pin/plugin version, account credentials/generation, model, effective
  channel, role, mode, and current eligibility. Neither a matching ID nor the
  fact that the candidate remains eligible is sufficient. A change affecting
  an alias invalidates its old plans even if an account survived. Do not add
  retries, fallback replays or fanout to conceal a change.
- **Logging/compatibility:** preserve historical `plugin-route:` logs. Update
  typed evidence alongside any future writer; don't expose credentials or
  turn cache diagnostics into a grant. No live readers consume `pr2` here.
- **Acceptance:** run the real one-alias member-change, unaffected request
  continuity, winning-channel change, stale preview/rollback, revocation,
  failed publication and restart tests through actual data-plane dispatch and
  isolated upstream counters. This codec carries no runtime claim, throughput
  estimate, original supplier validation or multi-backend authority claim.

Hosted codec test filter: `cargo test --locked --bin aigx plugin_alias_route_id`.
Default and all-feature CI remain independent. Repo policy keeps Rust builds
on hosted CI.
