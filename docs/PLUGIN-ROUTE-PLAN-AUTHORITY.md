# Plugin route plans: atomic evidence producer (prototype)

**Status: test-only.** AIGX still dispatches the legacy plugin route binding and
performs its current checks. This work installs no runner, exposes no new route
or feature flag, adds no reads to the customer path, and changes no selection,
fallback, billing, or authorization behavior.

## What can produce the evidence?

The selector's current validated route book supplies the exact pre-enrollment
account, approved source model/public alias and selected route/channel. It does
not supply the sealed provider-account generation. A transport-side
resolve-by-account returns the provider account currently active there; it
cannot tell which account revision or credential generation was available when
the route was planned. Do not populate an inert "planned" field from that read.
The catalog transaction fence (#145) protects a catalog **write** from a
late model result. It is not a dispatch permit and must remain intact.

The prototype reads the existing route and provider KV rows in **one read-only
SQLite statement** on one local database. SQLite returns both values under the
same statement snapshot; Rust validates/deserializes the owned values after
releasing the connection lock. This bypasses a warm process-local route cache,
does not open a write transaction, and reads no credential payload row.

Against that single snapshot, apply the existing route eligibility checks for
the exact pre-enrollment account, model and alias, then resolve its unique
provider link, require active/unexpired eligible credential metadata and
compare the **full** route/provider source locks. Produce a server-side typed
plan from these facts, not from a customer/guest payload:

- Local route-book instance; pre-enrollment UUID and revision; current route and
  catalog revision; exact selected route binding including channel/mode and
  source model/public alias.
- Provider-account UUID, tenant/provider, account revision and credential
  generation, and full source lock. No bearer credential, context envelope or
  serialized guest value.

The baseline still has a global route version. The isolated prototype compares
a captured witness with current evidence exactly; any difference rejects the
old witness. Rechecking must never substitute a new witness or silently invoke
another account. Generated evidence is not a dispatch authorization.

## Off-path hydration and checked handoff (prototype)

The off-path implementation prepares the pair on a dedicated SQLite read-only
connection inside `spawn_blocking`, then validates the typed books without
holding the active request store's connection lock. A per-hydrator permit
bounds preparation/hand-off to one candidate, with no waiting queue. Both
metadata values have copy limits (8 MiB routes / 32 MiB providers); missing,
oversized or corrupt rows deny preparation. The permit follows the blocking
job even if its caller stops waiting.

Before moving the prepared result to an immutable in-memory view, compare both
original row values in a single statement against the server's **active**
FileStore, also off-path. An intervening route or provider write now refuses
handoff, even from another SQLite connection. This is intentionally
conservative for unrelated metadata edits. A new explicit prepare can recover;
there is no retry loop and no authority on partial/failing preparation.
Tests hold the candidate across real provider renewal and real route edits,
confirm each stale half is rejected, then exercise the new in-memory view.
The fixture's exact plan lookup/recheck methods receive no storage handle.

A successful checked handoff is only evidence at the instant of comparison.
It cannot make a long-lived view safe: a writer may commit immediately
afterward, and full-value equality cannot establish an out-of-band restore or
cross-process epoch. Do not wire the result into production dispatch.
Bind comparison, activation and subsequent invalidation to the shared
writer/publication fence before any reader can serve from it.

## Shared writer reservation (prototype)

The publication observer now rechecks the prepared pair while holding the real
local SQLite `BEGIN IMMEDIATE` writer reservation on the active store. That is
stronger than the checked handoff alone: a commit before acquisition is visible
to the check; a second connection cannot change either authority row between
the successful check and the observer. The SQLite callback has no writes. Its
result is exposed only if the transaction succeeds.

The test captures the intended runner before hydration from the real registry,
not from a transport lookup. While holding the SQLite reservation, it obtains
the registry's shared lock **without waiting** and requires the exact registry
incarnation, current version, package digest, generation and readiness.
No lease is acquired. The experiment attaches an opaque, test-only registry
epoch to every exclusive mutation, even unrelated or failed writes, so
disable/re-enable and replacement cannot reuse a prepared pin with the same
numeric generation. This is conservative instrumentation, not a shippable
invalidation mechanism. The scoped observer carries no launch permission and
cannot mutate either authority.

The integrated fixture commits a real credential renewal and a real route
update separately between prepare and observation, changes the live runner
generation and runs a disable/re-enable ABA. All stale observations are denied.
A successful observer holds both fences: a second SQLite connection gets
`SQLITE_BUSY` on either row, and a registry writer cannot acquire its lock.
After the observer returns a real provider revoke succeeds; an earlier
candidate is then denied. Invocation/active-lease counters stay at zero.
No process-wide cache, published authorization or hot-path database access was
added. No read can outlive this scope as a grant.

For production, all writes that can alter either persisted authority or runner
state must participate in a common publish/invalidate protocol. The DB lock
covers even uncoordinated same-file writers **during** the observer, not after
it returns. Explicit per-alias/per-account invalidation and runner activation
epoch, startup/restart and external-writer refusal/detection remain release
gates. A child process may go unhealthy independently of metadata; actual
dispatch must enforce its pinned lease and failure semantics. Do not use this
coarse test lock or compare two full rows in the customer request path.

## Evidence and remaining rollout gates

Tests cover two SQLite connections with a joint update stopped before commit,
then progress through real local lifecycle methods: login completes, a renewal
commits after the snapshot but before planning consumes it, an unchanged
candidate's old generation is still rejected, and a different account's
unchanged witness still matches. Revocation, route cache staleness
between independent store instances, full source-lock mismatches, a wrong model or alias,
an unready runner, missing rows and credential expiry all deny a witness or
invalidate one. These tests use no upstream, customer data, runtime worker or
transport. The source mismatch deliberately seeds synthetic conflicting
metadata, not a path for admitting an unverified package.

1. Move pair hydration off the request path. Publish an immutable validated
   local authority snapshot. The writer boundary has to cover route publish,
   unpublish, stage/sync/review, validation, account revoke and channel
   configure/rollback as well as provider link, login/renewal/CAS
   rotation, disable/revoke and runner activation/deactivation. A complete
   committed snapshot is read atomically, but the read alone is not a
   publication fence. Preserve the #145 catalog transaction guard.
2. Add the trusted per-alias boot/epoch proof to that snapshot; bind original
   route + provider metadata and exact runner version/digest/activation to one
   typed plan and carry it unchanged through the selector and bridge. Keep the
   native path separate. Capture current server time for expiry even when
   checking a previously published immutable state.
3. Establish a linearized admit-to-invoke boundary covering credential/runner
   generation and lease: a change before admission rejects the old plan; after
   admission only the previously allowed in-flight attempt may drain under its
   precise lease. Prove both production transports (chat and stream) reject stale
   or cross-account plans without invoking a worker. Each legitimate retry
   already admitted by existing policy needs its own current authorization,
   not a replay or unconstrained fallback.
4. Do not claim multi-backend safety: an external SQLite writer could change
   DB authority between local publications unless it participates in an
   exclusion/revision protocol. Scope publication first to a verified single
   authority; prove startup recovery, missed/unknown commits, out-of-process
   detection, restart/rollback and in-flight behavior separately. Do not enable
   v2 routing or claim compatibility, availability or throughput from this
   test.
