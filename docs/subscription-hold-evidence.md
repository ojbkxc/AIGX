# Subscription hold evidence

An administrator can query `GET /api/diagnostics/subscription-hold-evidence/{request_id}` with an exact gateway-generated `req-<UUID v4>`. It returns one evidence label:

- `recorded_pending`: at least one matching hold is in the loaded subscription store. It can belong to an active or interrupted request, or to a failed terminal write. This takes precedence when any loaded pool remains pending, even if another pool already has a receipt.
- `recorded_committed_allocation`: at least one retained receipt proves that a **positive amount was applied to one subscription allocation** in the persisted snapshot. This is not proof that the whole request, other allocations, or the wallet settled, or that the client received the output. We do not return this label if the subscription index failed to load completely.
- `unknown`: no sufficient positive or pending evidence. Release, zero applied quota, ordinary old/unlinked usage, evicted receipts, missing requests and incomplete reads can all result in `unknown`. Successful request logs do not change the evidence.

The lookup is uncached, admin-only and does not call providers, read request logs, return customer/hold/amount data, or write billing data. Chat Completions, Responses, Messages, Rerank and ordinary website chat/Dreamland share the reservation's first-party request ID with their request logs. Nothing is backfilled or automatically released, re-billed, or refunded.

## Single-writer guarantees and boundaries

Within one gateway writer, the used amount, removal of the exact hold, and optional receipt are stored in **one existing usersub KV write** before publishing the in-memory snapshot. The receipt is based on the positive change above the used amount after removing the original same-cycle hold, with the existing cap and reset behavior. Failed writes that report an error do not publish the candidate in memory; a database connection loss can leave the actual outcome uncertain until reopened. No new retries are added. A release or fully capped debit does not write a positive receipt.

Retention is the **latest 16 positive traced allocations per subscription**, in settlement order, not 16 requests globally and not a fixed period. It deliberately bounds record size. Normal subscription writes preserve retained receipts; eviction or a writer unable to preserve the new field can return `unknown`. This is not a financial ledger, data migration, or a guarantee against power loss/disaster. SQLite uses its existing single-statement KV replacement, PostgreSQL its single-statement upsert, and the JSON backend its existing temp-file rename; storage configuration and durability are unchanged.

Do not treat this as safe for multiple processes writing to the same subscription store. A later/stale whole-record update can overwrite another writer despite a DB row's atomic replacement. Before a multi-writer rollout, require database-side revision checks or a transaction locking and rereading the subscription record (PostgreSQL row lock, SQLite immediate transaction or revision CAS, JSON single-writer enforcement); make old writers refuse/shared-store mismatch visible; and verify two competing writers, duplicate-terminal requests, lost commit acknowledgment, restart, and cold/partial reads on each supported backend. Request-wide finality would additionally need a durable allocation manifest and cross-store semantics; this endpoint does not infer it.

## CI checks before release

Exercise legacy read, positive debit/hold/receipt persistence after actual backend reopen, failure before write, duplicate terminal operation, partial multi-pool pending precedence, capped/zero debit, release, expiry/reset/cancel/direct-writer preservation, eviction, and incomplete-load handling. In an isolated gateway fixture, verify anonymous/ordinary users cannot query, malformed IDs are rejected after authorization, and the three response states do not trigger writes. Cover SQLite and JSON feature builds, plus PostgreSQL integration with a local test database. Do not query production accounts or call providers.

## Requirements for request-wide recovery (not implemented)

A positive subscription receipt is useful for investigation but cannot authorize a financial change. Even a complete subscription index says nothing about wallet, API Key accounting, or delivery. The current synchronous settlement sequence and its in-memory finalization guard are not a durable transaction.

| Boundary | Durable proof needed before recovery can act |
| --- | --- |
| Admission | Persist a versioned request plan before its first financial mutation. Enumerate each intended subscription, wallet and API Key operation with an exact idempotency identifier. Do not store credentials or request content. A partially admitted plan remains incomplete. |
| Subscription | Write a version-checked debit, explicit zero, or release receipt in the same operation as that pool's hold and counter. A positive retained receipt in this feature is not a terminal receipt for the plan. |
| Wallet | Commit each operation receipt with the wallet delta and its journal entry. Treat lost commit acknowledgement, fallback-only journal gaps, and unattributed overflow charges as unknown until verified. |
| API Key | Persist an idempotent terminal receipt with the key counter. A process-local guard, an absent token, or an asynchronous flush is insufficient. |
| Delivery | Consider upstream execution, gateway accounting and client receipt separate facts. An emitted log or streamed bytes alone cannot resolve a missing component receipt. |

Begin with read-only reconciliation, resolving identities from the durable plan rather than searching customer logs or scanning other wallets. Missing, pruned, unreadable, unsupported, or conflicting evidence remains unknown. Before activating any automated debit or release, agree on the product rule for interrupted delivery, verify all crash boundaries on isolated backends, protect the financial namespace from ordinary sync/import, and enforce writer-version and concurrency guarantees. Nothing in the diagnostic endpoint enables financial repair.
