# Explicit provider-account usage query jobs

Administrator-only, local provider-account registry. Opening Accounts or reading
job status never starts a query. These are observations from pinned provider
runners, not customer balances, invoices or spend limits.

- POST /api/plugins/provider-accounts/usage-jobs: JSON
  `{"idempotency_key":"<canonical UUID>","accounts":[{"id":"<account UUID>","revision":1,"generation":1}]}`.
  Start freezes 1–32 explicitly selected active, eligible accounts in one tenant.
  One job may run at a time; rows run sequentially. Duplicate key, same actor
  and ordered selection returns the existing receipt, not a new worker. Another
  selection or a changed account returns a conflict. Idempotency/history lasts
  24 hours (max 128 jobs per 24 hours); stale clients must not resubmit an old
  POST. Only a new, explicit operator action may start another job.
- GET /api/plugins/provider-accounts/usage-jobs/{id}: caller-owned receipt;
  no provider reads. Job and item status, bounded reason, optional numeric
  balance and allowlisted unit; no untrusted plugin payload or credentials.
- POST /api/plugins/provider-accounts/usage-jobs/{id}/cancel: fences remaining
  queued work. An in-flight request may still finish. `cancel_requested` is
  not `stopped`. Worker timeout or an expired lease never triggers replay.
- Worker lease 45 seconds; job deadline ten minutes. Next receipt read/start
  reconciles expired leases: an in-flight row becomes unknown, untouched rows
  skipped. An expired or still-active remote operation is not guaranteed cancelled.
  Publication checks the account book and pinned identity in the same storage
  transaction; later rotation/revoke removes stale amounts from public results.
  Do not add amounts across units, windows or accounts. No recurrence is enabled.
