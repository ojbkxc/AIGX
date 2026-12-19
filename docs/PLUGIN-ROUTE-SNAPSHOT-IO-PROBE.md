# Plugin request registry I/O: narrow acceptance probe

Run the selector and pre-dispatch recheck actually called by OpenAI-style
request routing against a disposable SQLite store:

    cargo test --locked --bin aigx request_route_book_io_baseline -- --nocapture

No network, customer model calls, production state, or timing dependency. The
probe shows FileStore reads across a fresh store handle, 20 steady lookups, eight
serial admin toggles, and revoke. After each committed change it checks the
previous version cannot dispatch, then reads the current exact alias. No admin
read pre-warms the post-write snapshot. After the independent boot warm, the
first request is measured separately from bootstrap storage reads. This is not a count for other gateway
storage (auth, billing, rate limits) and does not measure RPS/TTFT. For a future
prototype set `AIGX_TEST_PLUGIN_ROUTE_ZERO_READS=1` to require zero registry
reads at these entry points, rather than asserting the currently observed
nonzero count as a desired invariant.

## Single-process publication boundary

1. Bootstrap validates stored local account metadata and prepares an immutable
   indexed route projection before serving plugin requests. Failure leaves
   plugin routes closed; native routing is independent. Credential/runtime
   authority remains separate; a plugin runner outage cannot be guessed away
   by a warmed record.
2. Audit **all seven** durable Book mutations: create account, stage catalog,
   record catalog sync, change approval/publication, apply channel configuration
   (including history rollback), record validation, and revoke account. Build
   from the winning transaction; don't choose previous versus next solely by
   route version, since an account/catalog/validation write can invalidate
   authority without changing that integer.
3. In the current single-instance SQLite mode, serialize setters per registry
   and close only plugin dispatch during transition, before durable revocation
   can make an in-memory view stale. After durable commit, atomically publish
   the complete new snapshot. On failed validation/refresh or ambiguous write
   outcome, remain closed until explicitly rehydrated off the request path.
   An already-authorized existing stream is not a new dispatch; its tail
   follows the gateway's existing cancellation and billing semantics.
4. Do not hold a global cache write lock while request selection waits on SQLite.
   Entry selection and last-moment binding/runner recheck must only access
   immutable memory; failure yields no eligible plugin target and cannot
   trigger extra upstream attempts or change native routing behavior.
5. The current cache is process-local and keyed by FileStore identity. Separate
   processes writing the same SQLite file, raw edits/imports of Book data, or
   heterogeneous-node writers do not notify this cache and are outside the
   local-single-instance contract. Do not upgrade this design to multi-writer
   use by polling a revision asynchronously and continuing to route from stale
   data. Multi-backend publication needs a trusted shared writer/monotonic
   generation plus a proven revocation barrier across nodes, with isolated
   race/restart fixtures before advertising compatibility.

The commit-to-publication test pauses a synthetic writer after its durable
SQLite mutation, while lookup/recheck assert no active plugin route and no
registry reads. Separate fixtures cover corrupt bootstrap and ambiguous write
failure. These tests do not validate a multi-process deployment, real provider
concurrency, or 10k/s capacity.

## Not yet no-downtime refresh

Version one deliberately closes the plugin registry for the brief fenced
publication window of *every* Book write. This is conservative for revokes and
is **not** the target for ordinary editing or safe refresh. The next design
should classify the exact loss-of-authority set before exposure: keep ordinary
non-dispatch-affecting edits on the already-approved generation, and for a
destructive change fence only affected account/alias authority before commit.
For an ordinary failed refresh, keeping the prior generation is safe only
when the authoritative membership, source pins and provider/credential
generations are independently proven unchanged; ambiguous writes, downgrades
and revocations stay closed. The current global route version alone cannot
prove unaffected bindings, so a finer-grained authority stamp and fresh
pre-dispatch recheck are design requirements, not claimed behavior.

The serial synthetic probe prints a maximum end-to-end admin mutation time
as an upper bound, not an actual production interruption measurement; the
controlled commit barrier separately counts rejected plugin selections and
rechecks during a test-controlled pause. The browser/backend E2E pairs a
bounded cohort of native requests with plugin edits. Together these do not
substitute for measuring customer P99 or plugin misses under sustained load.
