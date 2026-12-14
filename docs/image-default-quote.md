# Read-only default image fee estimate

`POST /v1/images/quote` uses the same API Key as the image request. Its
entire input is `{"model":"exact-model-id"}`. It only describes **one**
image with no size or quality override, and rejects unknown input fields.

Example response:

```json
{
  "model": "exact-model-id",
  "image_count": 1,
  "estimate": { "state": "known", "amount_quota": "100" }
}
```

The amount is a decimal string in gateway **quota**, not currency. It is a
nominal estimate under the configuration observed by the gateway for this
key. It is not a reservation, price lock, eligibility guarantee, confirmation
that a request was issued, or promise of a wallet debit. An explicit free
model can return known `"0"`; unknown estimates return
`{"state":"unavailable","amount_quota":null}`.

The supported subset requires an exact listed public-name price, exact
operator-declared image output, an enabled catalogue channel, no model
alias and no key-level provider restriction. The server uses the key
owner's billing group and current subscription mode. Explicit count prices
in a count plan and fixed-per-call catalogue prices in a non-count plan
can be quoted; do not treat text-token tariffs, legacy flat fallback, inferred
image support, or unrecognized/unstable settings as an image quote. The
endpoint checks authorization and reads current pricing only. It does not
resolve an actual route, send traffic upstream, write request logs, reserve
usage or funds, or change the billing and fallback policies.

A quote can become stale if key permissions, subscription, pricing, or
model configuration changes after it returns. The operation does not
provide an executable quote ID or send the generation request. An
option-specific quote remains out of scope until all eligible routes have
explicit compatible dimensions/quality declarations.
