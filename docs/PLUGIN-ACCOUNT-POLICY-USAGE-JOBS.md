# Provider-account policy and usage jobs: implementation contract

Design only. A read-only snapshot is not a job, an upstream budget, or a billing balance.
Never advertise a setting until the corresponding runtime path enforces it.

## Per-account transport and admission

- Persist an optional policy identified by tenant and stable provider-account ID.
  Store expected revision, proxy profile reference, concurrency limit, RPM, queue timeout,
  and explicit field inheritance. Distinguish omitted, clear-to-inherit and an explicit limit.
  Do not ingest proxy credentials or URLs through the account API.
- A mutation requires the existing administrator gate, an account/revision check inside
  the write transaction and an allowed egress profile in the same tenant. Keep a bounded,
  credential-free audit record. Disabled/revoked accounts do not become eligible.
- Resolve effective policy on dispatch, not when rendering a form. Shared channels must
  not accidentally receive an account-specific override. Fail closed if the selected proxy
  profile cannot be resolved; do not silently send direct.
- Define which upstream attempts count toward RPM before implementation. Enforce it
  together with a leased concurrency slot across processes, keyed by tenant/account.
  Policy edits must not silently reset counters or revive expired authorizations.
  Give every attempt a unique receipt; release exactly once on success, error or cancel.
  Recover abandoned slots after a bounded lease; do not record an unstarted attempt as sent.
- Acceptance: concurrent SQLite handles and PostgreSQL workers; cap 1 admits at most 1;
  queue deadline and crash release; double finalization; changing profile/policy or revoking
  during queue; retries and no direct fallback. Test with local synthetic transports only.

## Separate usage-query job service

- Starting a job freezes the explicitly selected IDs, revisions/generations and query
  scope; enforce administrator authorization, an item cap and an idempotency key.
  Limit per-account/tenant work and obey the same provider permission and egress policy.
- Persist queued/running/succeeded/failed/skipped states per target, a monotonically
  increasing results revision, bounded deadlines and worker leases. Cancellation is
  requested first; display stopped only after remaining targets are fenced. A crash
  during an upstream call yields an unknown outcome, not an unconditional retry.
- Validate current identity/generation before dispatch and result publication; a stale
  response cannot populate a newer account. Keep unknown separate from zero, report
  only bounded allowlisted observation fields, and never store opaque provider payloads.
  Numeric windows with different units or reset times cannot be summed.
- Status/snapshot reads must not call a provider. Any future recurring job must be
  separately opted in, not started by opening Accounts. Results are provider observations,
  not settlement or chargeable events.
- Acceptance: duplicate start; concurrent cancellation; partial results and unsupported
  providers; stale result after rotation/revoke; restart recovery; removed account;
  mixed nonadditive units; storage unavailable after success; no credential/customer data
  in stored results, logs or API errors.
