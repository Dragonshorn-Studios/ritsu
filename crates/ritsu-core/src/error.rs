//! The single error type that crosses every boundary.
//!
//! `code` is what clients branch on (it mirrors `ErrorCode` in
//! `packages/protocol`); `message` is short, user-facing prose.

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Serializes as `{ "code": "...", "message": "..." }`, which is exactly what
/// the window and the browser extension receive.
#[derive(Debug, Error, Serialize)]
#[serde(rename_all = "camelCase")]
#[error("{message}")]
pub struct Error {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidRequest,
    InvalidUrl,
    ProbeFailed,
    EngineMissing,
    NotFound,
    Unavailable,
    Internal,
    /// Used inside the app when a job is cancelled; never sent to clients.
    Cancelled,
}

impl Error {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }

    pub fn invalid_url(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidUrl, message)
    }

    pub fn probe_failed(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::ProbeFailed, message)
    }

    pub fn engine_missing(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::EngineMissing, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Unavailable, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn cancelled() -> Self {
        Self::new(ErrorCode::Cancelled, "Cancelled")
    }
}

impl From<std::io::Error> for Error {
    fn from(value: std::io::Error) -> Self {
        Self::internal(format!("File system error: {value}"))
    }
}

impl From<rusqlite::Error> for Error {
    fn from(value: rusqlite::Error) -> Self {
        Self::internal(format!("Database error: {value}"))
    }
}

impl From<serde_json::Error> for Error {
    fn from(value: serde_json::Error) -> Self {
        Self::invalid_request(format!("Malformed JSON: {value}"))
    }
}

impl From<reqwest::Error> for Error {
    fn from(value: reqwest::Error) -> Self {
        Self::unavailable(format!("Network error: {value}"))
    }
}

impl From<zip::result::ZipError> for Error {
    fn from(value: zip::result::ZipError) -> Self {
        Self::internal(format!("Archive error: {value}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_serialize_in_snake_case_to_match_the_protocol() {
        assert_eq!(
            serde_json::to_string(&ErrorCode::EngineMissing).unwrap(),
            "\"engine_missing\""
        );
        assert_eq!(
            serde_json::to_string(&ErrorCode::ProbeFailed).unwrap(),
            "\"probe_failed\""
        );
    }

    #[test]
    fn messages_render_without_the_code() {
        let error = Error::not_found("Job 7 does not exist.");
        assert_eq!(error.to_string(), "Job 7 does not exist.");
    }
}
