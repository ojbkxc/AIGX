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
  Do not add amounts across units, windows or accounts. No recurrence is enabled by default.

## Separately opt-in recurring observation (local SQLite registry)

The manual API remains unchanged. The scheduler is disabled unless the deployment
explicitly sets `AIGX_ENABLE_ACCOUNT_USAGE_SCHEDULES=1` and the administrator
enables an individual account policy. A read of Accounts or of a schedule is not
an invocation.

- GET/PUT `/api/plugins/provider-accounts/{id}/usage-schedule`: the returned
  `schedule` contains the pinned account revision/generation, policy revision,
  enabled state, interval (15–720 minutes), next run timestamp, last job ID,
  pause reason, worker availability, account query permission (`query_enabled`),
  and zero automatic retries. If a new plan can use the account's saved query
  preference exactly (whole minutes in 15–720), it is shown as the initial
  draft. Otherwise the draft shows 60 minutes. Existing plans keep their
  authorized interval. Turning off account queries blocks new activation
  without blocking the administrator from stopping an existing plan.
- A PUT supplies `expected_revision`, `expected_generation`,
  `expected_policy_revision`, `enabled`, and `interval_minutes`. An account
  revision/generation mismatch fails instead of silently changing the target.
- The scheduler uses the same bounded, persisted usage-job ledger; one job at
  a time, no catch-up burst, no retry of uncertain outcomes. A failed or missing
  prior receipt or changed account pauses the schedule. Disable fences queued
  work but cannot undo an already-started remote request.

This is provider-reported observation, not a customer billing balance. Tests use
isolated records; no production schedules are enabled by this change.

## Global pacing for authorized schedules

The admin endpoint `GET /api/usage-schedule` exposes `workerAvailable`; the
maintenance overview reports `usageScheduleAvailable`. With no local SQLite
worker, configuration is informational and nonempty PUT requests return 400.
An empty PUT is a read. With a worker, PUT merges only supplied fields in the
same transaction as the schedule ledger. Unknown and read-only fields are
rejected. Existing TOML provides numeric defaults. All switches start off.
Saving a policy never enrolls an account or invokes a provider.

- Only enabled, eligible, opted-in accounts using `scheduleMode=global` follow
  this policy. Fixed mode retains its own 15–720 minute interval. Disabled
  accounts always use `skip`. Other disabled modes and the disabled interval
  cannot be set on this worker.
- An observed local model attempt after a confirmed read may bring the next
  check forward after both cooldown and settlement. Activity is process-local
  and does not establish a charge. Extra checks use only headroom left after
  reserving normal scheduled reads within the 120-slot rolling daily budget.
- Idle floors can delay a read up to 1440 minutes. At the 24-hour retention
  boundary the scheduler can retain a successful job's timestamp without
  its balance. Missing or ambiguous outcomes still pause the plan.
- Shared idle floors and spacing apply to accounts with the same provider
  and configured egress. Proxy secrets are not persisted in scheduling data.
  The worker checks once a minute. The next timestamp is an estimate and
  can move as activity, budget, or other schedules change.

Batch and scheduled reads publish the redacted windows and summary together.
Later start time wins, including when an older response arrives last. Job
history remains actor-scoped. A timeout clears the previous positive signal.
A reset scan still requires a matching generation, a fresh snapshot, and a
live model-specific recheck. Jobs and warmup use one provider query attempt.
Only direct interactive balance queries apply the account retry setting.
