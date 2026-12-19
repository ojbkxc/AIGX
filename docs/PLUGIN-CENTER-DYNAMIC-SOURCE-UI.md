# Plugin Center: dynamic Agent2API source acceptance

This defines frontend acceptance, not a claim that Agent2API official or community feeds are installed, imported, or usable today.

## Existing contract and boundaries

- An administrator enters explicitly trusted HTTPS source configuration. `GET /api/plugins/sources` returns committed source metadata; `POST /api/plugins/sources/:id/refresh` asks the **server** to refresh at the expected source revision. A successful refresh replaces the selected source snapshot and invalidates any package preview. Component render, list fetch and detail expansion perform no refresh, package download or install.
- Current source snapshot types are the native AIGX catalog format, not the upstream release feed. The browser must not directly fetch the official/community URL, reinterpret its release JSON, invent a default enabled source, choose a guessed signer, or ship a hard-coded ID/version list. Support for source adapters must come from server-provided source and release metadata; the existing custom-source flow is preserved.
- A catalog entry is discovery only. For the exact chosen source, snapshot, plugin and version, `POST /api/plugins/sources/:id/verify` is a separate package verification preview. Trust, unsupported protocol, authorization and package digest must not be inferred from a host name, category, a URL or nonempty bytes. An official original with a signature format that the backend does not verify must never inherit the custom unsigned acknowledgment path.
- Approval is explicit and version-/revision-bound. Enabling uses a separate lifecycle action. The current install list returns **global** runner flags, not exact per-version readiness. A future version status must bind source/archive + plugin ID + installed version + runtime generation and be returned in a bounded bulk response. Runner readiness alone does not mean an account is authorized, a route is active, or a real customer request has succeeded.
- Magpie script providers require their own protocol/admission and isolated runner; seeing a native feed entry cannot promote a script, package, or child provider to installed or route-eligible.

## Release checks once the server exposes a real adapter

1. Start with an official test feed snapshot A; refresh via the real administrative endpoint to test snapshot B, which introduces a previously unseen plugin/version. The new row appears without changing or rebuilding frontend source. Use the source/snapshot revision and real digest; an unsupported protocol remains visible as discovery only, with the server-provided reason and no approval action.
2. Select a supported original release. Verify only those fixed archive bytes and explicitly approve and enable. Check package trust, package identity and execution through the real server using isolated test fixtures. No approval/enable request merely by changing tabs, opening rows, refreshing the list or learning of a new version.
3. Change the snapshot/revision, remove the asset, or return an invalid/unknown signature format. No stale approval; no unsigned fallback; failed refresh keeps the last actually saved snapshot with a failure indication and never invents results.
4. Return global ready due to plugin A while plugin B is approved, stopped, or has no version-specific runtime evidence. Never show B as ready. For a multi-provider package, exact child identity still must come from the authorized runtime. Verify the admin workflow on desktop and mobile and keep ordinary customer routing unchanged.
