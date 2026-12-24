# Plugin accounts: v3.7.5 acceptance map

Compare A2A 50281f8 desktop accounts-page/list-body/table-row and add-account panels, and mobile AccountsView / AccountsFilterSheet / AccountSheets, against the AIGX plugin-account route (/channels?tab=provider-accounts, starting at 5662ff3). This is a behavioral inventory, not certification of runtime parity. Do not use legacy account-pool surfaces as substitutes.

| User journey | AIGX checkpoints | What still needs separate evidence |
| --- | --- | --- |
| Add: choose agent/web/API, choose provider, create and configure | AddAccountDialog, AddAccountDeclaredFieldsPane, LoginPanel; verify exact provider identifier, method order, inputs and final account | Each original plugin/version, actual callback/device flow, embedded browser, file handling and cancellation require individual capability checks. A visible option is not a successful login. |
| Add/edit secondary panes: forwarding, models, query, limits, network, provider | AccountSettingsDialog, AccountSettingsPanes, AccountUsageSchedule and AccountRpmPolicy; verify reopen/persistence | A link to the routing proxy list does not prove per-account forwarding; RPM is not a logical concurrency limit. |
| Page title, refresh, update status, hidden accounts, scheduled jobs, batch toolbar | PluginAccountsPage, HiddenAccountsDrawer, DurableUsageJob and BatchActionsDialog | Verify button target/scope, stale selection and partial failures. Browser refresh of local metadata is not upstream credential renewal. |
| Group headers/order, filter, search, paging, select and visible totals | AccountListControls, GroupSettingsDialog, AccountTable, AccountMobileView | Test named/ungrouped, repeated names across providers, bulk selection with hidden or filtered rows and reorder under filters. Display order is not proof of runtime priority. |
| Table headings, column chooser, sorting, balance and limits details, per-row menus | AccountColumns, AccountTable, AccountUsageDetail, localBodyPhases | Distinguish unavailable from zero; local response-body counts are not all upstream connections. Daily burn and multi-window limits need matching timestamped upstream data. |
| Edit/enable/disable/revoke/delete, reveals, export, provider-specific actions | AccountSettingsDialog, RevealCredentialsDialog, accountMetadataExport, deleteSelected and scoped account APIs | Distinguish revoke from delete. Metadata export is not credential backup. Do not assume desktop launch/switch, warm-up, credit reset or provider-specific actions exist merely because the provider appears. |
| Batch changes: query, renewal, scheduling, proxy, limits and group settings | SelectedUsageQuery, renewSelected, BatchActionsDialog and GroupSettingsDialog | For each bulk operation verify eligibility, confirmation and failures. One job or group label is not evidence for bulk proxy, limiter rule/strategy replacement or group dispatch changes. |
| Mobile provider cards, selection, filters, reset and per-account settings/actions | AccountMobileView, account-mobile.css, shared rendering and dialogs | Expiry uses disclosed expiry only (7-day window); a balance reading is not the same as healthy/positive quota. Provider selections count as one facet. Unknown expiry and missing or unrecognized balance snapshots stay distinguishable. |
| Credentials, refresh, realtime status, usage windows, priority and network | Review account-specific server contracts together with each UI operation | Mock-only tests do not establish actual provider success, cross-executor behavior or production deployment. A comparator-only feature without a suitable contract stays a gap. |

Run the focused mobileAccountFacets and PluginAccountsPage unit suites, then plugin-account-menu-journey on the mobile Playwright project with the rebuilt frontend. The latter opens the actual account route using fixture responses; it does not exercise providers or a production account.

### Mobile detail-sheet exceptions

- A2A exposes rate-limited, needs-relogin and expired status; its usage filter distinguishes balance, pending verification, not queried and failed. AIGX has account status, expiry evidence and balance readings. Absence of a numeric balance cannot distinguish the last three A2A states.
- A2A offers enable, clear-limit, promote, credential refresh, query usage, rename, proxy selection, and query schedule configuration. In AIGX test scoped enable/refresh/rename/query directly; the account-order policy is opt-in and narrower than a general promote action. AIGX RPM configuration is not permission to clear upstream limits. Do not present the proxy management link as a successful account binding.
- A2A also offers provider-specific desktop handoff, warm-up and credit/plan views. Confirm support against the exact installation and account, not a brand display label. Neither this UI test nor the comparator certifies a live credential exchange.

### Follow-up integration: account interactions and verified observations

- Group-header actions now use the actual matching group, expand a checkable account list, and preview the precise selected targets. Group rename uses a full snapshot CAS (legacy numeric member revisions remain supported), including empty groups.
- SMS login respects the plugin's declared digit lengths and server cooldown, permits an explicit resend, and rejects stale verification without terminating the usable session. Each secret action clears submitted inputs. This remains a user-initiated flow; no provider login was exercised.
- Account status filters distinguish disclosed credential expiry and the latest recorded failed authentication session of the current generation from dispatch eligibility. Direct (non-session) errors are not inferred as a re-login requirement.
- Usage windows and local native-attempt observations show scoped recorded readings, units and timestamps. Unknown never means zero; overlapping windows are not summed. Historical daily consumption still requires longitudinal evidence.
- Account-name masking in the list, keyboard row actions and private catalog linkage are usable entry points. Masking is a presentation setting, not a credential-security boundary. Private catalog creation does not publish models or activate an executor.
- Outstanding: system-wide provider grouping and persisted sorting controls, provider-specific live login/desktop capabilities, complete usage history, cross-instance logical concurrency and verified network transport. Do not claim complete A2A parity on the strength of this checklist or a mock browser test alone.

### Model pane acceptance split (A2A 50281f8)

The upstream Add Account model pane has two separate workflows; a review link or catalog association alone is not parity.

| Workflow | Required acceptance |
| --- | --- |
| Custom API supplier model selection | Open the supplier draft from the plugin account picker. Add model IDs manually or explicitly fetch via the supported connection contract; search, select and remove IDs; save the draft through the ordinary supplier creation form and reopen to verify the same selection. Cancel must not create a supplier. Do not silently change publication or prices. |
| Built-in provider model management | Inspect the exact selected installation/account scope; read the saved model list, stage individual or filtered-batch actions, preview/apply an explicit write, and reload. AIGX private draft staging is not A2A provider-wide enable/disable. Keep the private catalog, provider/channel model state, customer publication, and automatic-enable policy separate. If no exact provider-wide contract is available, preserve that as a distinct gap. |

The desktop/mobile account-menu smoke is an entry and cancellation check, not a model-save or live-provider login certification. Exercise a selectable provider and persisted draft independently.
