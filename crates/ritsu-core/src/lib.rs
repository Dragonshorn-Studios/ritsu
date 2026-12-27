//! Downloading, tagging and library logic for Ritsu, with no UI dependencies.
//!
//! The Tauri crate in `apps/desktop/src-tauri` is a thin adapter over this:
//! everything that can be unit-tested without a window lives here.

pub mod accent;
pub mod cli;
pub mod config;
pub mod covers;
pub mod db;
pub mod engine;
pub mod error;
pub mod events;
pub mod ids;
pub mod ipc;
pub mod library;
pub mod mediamonkey;
pub mod metadata;
pub mod model;
pub mod musicbrainz;
pub mod native_host;
pub mod pacer;
pub mod paths;
pub mod pot;
pub mod process;
pub mod queue;
pub mod registration;
pub mod service;
pub mod shell;
#[cfg(test)]
mod stand_in;
pub mod tags;
pub mod util;
pub mod youtube_auth;
pub mod ytdlp;

pub use error::{Error, ErrorCode, Result};
