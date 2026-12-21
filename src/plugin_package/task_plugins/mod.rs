//! Agent2API v3.7.4 scheduled task plugin subsystem.
//!
//! Layering:
//! - [`types`]: `@agent2api-task-plugin` header parsing/normalization, job and
//!   run views, bounded 5-field Cron + IANA timezone helpers;
//! - [`store`]: FileStore-backed job/run persistence, AES-256-GCM encrypted
//!   secret fields and `ctx.storage` snapshots, atomic due-job claim, run
//!   history pruning and startup recovery;
//! - [`drafts`]: FileStore-backed **disabled draft** versions for imported or
//!   edited single-file task scripts (never approved, never executable);
//!
//! - [`resolve`]: resolves enabled, approved plugin-center `scheduled_task`
//!   installs and verifies their content-addressed script artifact;
//! - [`driver`]: pinned QuickJS runner invocation, capture-state envelope,
//!   script result normalization and uncertain-outcome classification;
//! - [`scheduler`]: 5s tick, single-flight guard, manual/scheduled/action runs,
//!   stop, startup recovery and no automatic retry.
//!
//! Boundaries kept explicit:
//! - this subsystem is admin-only and separate from customer wallet check-in
//!   (`/api/checkin`, `user::checkin`);
//! - `ctx.notify` and `ctx.captcha` stay fail-closed until the runtime wires
//!   real delivery channels (declared-permission checks are enforced by
//!   `TaskHost`);
//! - no real upstream task plugin package is bundled or executed by tests
//!   without the runtime and an explicitly installed, signed/approved package.

pub(crate) mod drafts;
pub(crate) mod driver;
pub(crate) mod resolve;
pub(crate) mod scheduler;
pub(crate) mod store;
pub(crate) mod types;

pub(crate) use scheduler::spawn_scheduler;
