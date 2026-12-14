# Image options and one-image quote contract (proposed)

**Not an enabled API.** The current studio keeps upstream defaults and links to the model price catalog, not to an estimated charge. Missing metadata means unknown, not free and not a preset supported by every supplier.

## Why the existing APIs are insufficient

- `GET /v1/models` flattens duplicate public IDs into one catalog representative. Its model capabilities establish discovery, not support for every candidate selected by routing, alias mapping, channel overrides, backup entries, or fallback.
- `POST /api/pricing/estimate` estimates a token request under a dashboard session/group. It does not reproduce image POST metering for the selected API key, the resolved billing group, all possible alias targets, or the active subscription mode. A rate card is not a one-image quote.
- `src/api/openai/images.rs` forwards options to bridges and charges via the real gateway billing resolver. A provider may already have generated an image when its outcome is ambiguous; no probe, paid test, or auto retry is allowed as part of a quote.

## Operator declaration and validated public projection

1. Future declaration lives on **channel identity + exact upstream model + image protocol + operation** (generate only initially). Store an optional versioned list of at most 16 exact `(size, quality)` combinations, not independent sets that imply a Cartesian product. Each supplied field has a bounded length and a supported protocol enum/pattern. A null field means that particular parameter is omitted, not sent as JSON null. No provider URLs, arbitrary JSON, tokens, image results, or pricing override live in this declaration.
2. Validate declaration on the server with explicit operator authorization and retain provenance/revision. Missing, invalid, or legacy records cannot advertise explicit options. Do not infer combinations from the model name, a provider's generic branding, image input support, or either catalog alone.
3. Project options for the authenticated inference key and exact public model using the **same eligibility rules** as generation, without routing side effects, reservations, cooldown changes, probes, or upstream calls. Resolve aliases and every usable candidate, including fallback or backup endpoints. Advertise only the intersection of their explicit declared combinations. If route metadata, an override, or eligibility cannot be pinned, omit the affected combination. Never combine a size from one provider with a quality from another.
4. For selected explicit options, recheck exact combination and eligibility at dispatch under the current policy. If stale, reject before sending upstream rather than falling back silently. The existing no-option request remains backward compatible and does not send size or quality.

## One-image pricing contract

Proposed read-only `POST /v1/images/quote`: own gateway bearer credential; exact public model ID, selected option combination or omitted options, and exactly one image. Do not accept a caller-supplied billing group or cost. The response carries **separate** option metadata and price state:

```json
{
  "model": "synthetic-image",
  "image_options": {
    "combinations": [{"id":"square-standard","size":"1024x1024","quality":"standard"}]
  },
  "estimate": {
    "state": "known",
    "amount_quota": "125",
    "currency_display": null
  },
  "expires_at": "2026-12-14T00:01:00Z",
  "quote_id": "opaque-owner-bound-fixture"
}
```

A known price is emitted only if the **actual one-image billing calculation** can be reused with the key's group, active mode, selected option, and alias policy, with the same result for all eligible candidates. An explicit known zero is different from `{"state":"unknown","amount_quota":null}`. Quota is encoded as an exact decimal integer string; display currency is optional, jurisdiction-neutral, and never the funding source. The estimate is not a debit, a hold, a refund promise, or proof of entitlement/remaining balance. If dimensions affect external billing but AIGX cannot quote that, mark unknown rather than borrowing text token rates.

For a future accepted `quote_id`, bind it to key identity, public model, operation/selection, one image, eligible configuration/pricing revision and expiry; do not expose channel IDs. Before paid dispatch, reauthorize and re-evaluate. A mismatch returns a deterministic stale-quote outcome before any upstream request and requires explicit reconfirmation. Never silently change the selected combination, price, or funding policy. Requests without a quote keep the existing behavior and no options invented by the browser.

## Synthetic acceptance cases for implementation

| Fixture | Required outcome |
| --- | --- |
| Legacy route with output tag but no option declarations | No size, ratio, or quality fields are sent; quote unavailable. |
| Explicit output list says text only despite a legacy image tag | Exclude from the image generator, not promoted from the tag. |
| Channel A declares square/high and wide/default; B declares square/default only | Empty intersection; do not advertise square/high or square/default. |
| Both candidates explicitly support only square/high | Advertise that single pair; no independently inferred aspect-ratio option. |
| Eligible route changes or quote is reused with another key/model | Reject stale or unauthorized option before dispatch; no payer data disclosed. |
| Count plan, wallet-only key, and model alias have different existing policies | Resolve each via real billing with its credential; varying/unverifiable quote is unknown. |
| A genuine free route and an unknown route test | Known zero in the first, unknown in the second, never interchangeable. |
| Fake fetch spies and stores for quoting | No upstream calls, routing cursor/probe mutations, or quota writes; successful generation still requires separate explicit action. |
| Ambiguous generation result | No automatic second attempt; use the gateway request reference for owner-scoped lookup if present. |

This groundwork changes image model discovery only: an explicit negative or invalid output declaration is never overridden by the legacy image tag; output-undeclared old gateways remain compatible. A persisted operator UI, public option/quote endpoint, and dispatch enforcement are deliberately not wired until the route and billing contracts above can ship together.
