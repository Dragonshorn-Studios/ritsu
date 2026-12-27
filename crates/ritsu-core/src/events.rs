//! Event topics and the callback type used to deliver them.
//!
//! The core crate never knows who is listening. It hands events to a sink;
//! the service then fans them out to the window and to connected browsers.

use std::sync::Arc;

/// A job changed: status, progress, tags or file path. Payload: one `Job`.
pub const JOBS_UPDATED: &str = "jobs://updated";
/// Jobs were added or removed. Payload: empty.
pub const JOBS_CHANGED: &str = "jobs://changed";
/// An engine install or update progressed, finished or failed. Payload:
/// `EngineProgress`.
pub const ENGINE_PROGRESS: &str = "engine://progress";
/// A PO Token server or plugin install progressed, finished or failed.
/// Payload: `PotProgress`.
pub const POT_PROGRESS: &str = "pot://progress";
/// Settings changed. Payload: `Settings`.
pub const SETTINGS_CHANGED: &str = "settings://changed";

/// Receives `(topic, JSON payload)`.
pub type EventSink = Arc<dyn Fn(&str, &str) + Send + Sync>;
