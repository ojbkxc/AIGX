# Per-alias fencing proof, not a production rollout

This test-only prototype drives real `Registry` / SQLite channel and
revocation transactions, then checks a separate immutable view. It does not
change the gateway ID or authorize any real provider requests. The current
production ID `plugin-route:<global-config-revision>:<account-id>` cannot by
itself prove which of two aliases sharing one account and source has been
selected; do not loosen global generation checks under that scheme.

## Candidate v2 identity

An internal ID encodes `pr2:<boot-v4-uuid>:<nonzero-epoch>:<base64url-normalized-alias>:<account-v4-uuid>`.
The alias uses the same ASCII-only case folding as registry lookup, has the
existing 128-byte maximum, and round-trips canonically (using unpadded
base64url); epoch is an exact positive decimal. Boot rotates per process,
making accidental generation reuse after a restart or across nodes fail
closed. This is not a signature or customer-facing credential. The dispatcher
must already possess a trusted binding containing the chosen account, exact
upstream model, and immutable source pin. Recheck compares the recorded source
lock, model, provider+version, target, account, role, effective channel and
dispatch mode against the fresh authority as well as matching requested
alias, epoch, and boot. Two aliases can legitimately share account, upstream
model, pin and the same initial epoch without being interchangeable. Use
the current provider runtime and credential generation check after the
read-only routing projection; retain #145's same SQLite write-transaction
catalog guard when moving its writer under snapshot publication.

## One changed alias exactly

1. Build the proposed view from exact preview and authority; compare all
   alias-to-qualified-members maps. Removing one member changes its alias
   epoch for **every old plan**, including surviving candidates on that alias.
   Unchanged aliases keep the same authorization epoch. Admin expected
   channel revision, global configuration revision, and exact Book review
   token still guard the write.
2. Before write, atomically publish a narrow fence against the single changed
   alias and keep other routes at the already-approved snapshot. Verify the
   prepared base again inside winner serialization before opening this scope.
3. Only publish the fully approved candidate after the durable operation
   returns exact confirmed state. Unknown write result, rollback failure,
   failed publish, invalid configuration, process abort or unresolved impact
   must fail closed, not reuse a superseded authorization. The prototype
   deliberately rejects multi-alias changes from the narrow path.
4. Nothing retries or replays calls admitted earlier; this proves what a
   newly rechecked binding is permitted to do. Do not change existing request
   lifetime, charge, cancel or retry policy to conceal a race.

The synthetic proof uses the actual opt-in codec in
`src/bridge/plugin_alias_route_id.rs` and two aliases with the same account/model and equal
initial epochs, changes one via a real authorized account removal, proves
unchanged plans across SQLite commit and rejects old plans for a surviving
candidate, then revokes another member via the real registry. It also rejects
unexpected or stale epochs, wrong commit contents and a failed/stale durable
write. For production, add gated original loopback E2E with actual
pre-dispatch validation, live runtime generations, per-route publication
instrumentation, and redacted historical trace support for both ID versions.
There is no multi-backend or performance envelope claim here.

## Exact pre-dispatch fixture

The test-only writer extends the real SQLite Book mutation by inserting a
bounded fixture witness containing the exact committed Book and proposed alias
epochs in the same journal transaction as channel history/audit. It checks
the complete preceding Book and the existing administrator review token in
the transaction. A forced duplicate witness insert rolls back the Book,
history and audit; the scoped view must not publish. An unrelated old plan
can proceed only when the previously captured immutable source/model/role,
account, mode, alias and boot+epoch match; replacing the ID with another valid
candidate or changing the upstream model is rejected.

The local request test permit can be consumed only once by competing callers.
It is not part of the identifier and does not add a production retry policy.
That one use tests the decision boundary with a counted stub, not a real
bridge dispatch or held cancellation. A real existing rollback intentionally
closes this unsupported prototype view first; it then proves the previous
witness does not match the later durable configuration, even though rollback
can restore the old member settings.

Before wiring a real request: require **all** authority writers, including
rollback/revoke and runtime credential changes, to participate in a common
same-transaction generation and publication fence; replace the fixture
witness with a bounded durable schema and preserve the existing #145
credential gate. Tie the trusted plan to the true runtime recheck immediately
before actual transport, without relaxing native route or charging behavior.
Boot rotation, isolated requests, first attempt and legitimate explicit retry
must be exercised through the real dispatcher; this change supplies none of
that production wiring.
