//! The named pipe server behind the browser bridge.
//!
//! Browsers reach the app only through native messaging: the browser starts
//! `ritsu.exe` as a host process, which relays frames between the browser's
//! stdio and this pipe. A pipe was chosen over a local TCP port on purpose:
//! a web page cannot open one, so nothing running in a browser tab can send
//! the app requests.

use std::io::{self, Read};
use std::sync::Arc;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::sync::broadcast::error::RecvError;

use crate::error::Error;
use crate::events::JOBS_UPDATED;
use crate::model::{NativeEvent, NativeRequest, NativeResponse};
use crate::service::Service;

/// Generous for the payloads in play, and small enough that a stray writer
/// cannot make the app allocate without bound.
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// The host sends this when the browser closes its end. Without it the app
/// would not notice: the host's pipe handle stays open until the app does.
pub const DISCONNECT: &[u8] = br#"{"type":"disconnect"}"#;

/// The fallback answer when a response cannot be serialized (it always can).
const SERIALIZATION_FAILED: &[u8] = br#"{"id":null,"ok":false,"error":{"code":"internal","message":"Ritsu could not encode its answer."}}"#;

/// Appends a frame: a 4-byte little-endian length followed by the payload,
/// exactly as browsers speak native messaging.
pub fn encode_frame(payload: &[u8], out: &mut Vec<u8>) {
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
}

/// A complete frame ready to write.
pub fn framed(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + payload.len());
    encode_frame(payload, &mut out);
    out
}

/// Checks a length prefix read off the wire.
fn frame_length(header: [u8; 4]) -> io::Result<usize> {
    let length = u32::from_le_bytes(header) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame length out of range",
        ));
    }
    Ok(length)
}

/// Reads one frame. `Ok(None)` means the peer closed the stream cleanly.
pub fn read_frame<R: Read>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    match input.read_exact(&mut header) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let mut payload = vec![0u8; frame_length(header)?];
    input.read_exact(&mut payload)?;
    Ok(Some(payload))
}

/// [`read_frame`], for async streams such as named pipes.
pub async fn read_frame_async<R: AsyncRead + Unpin>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    match input.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let mut payload = vec![0u8; frame_length(header)?];
    input.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

/// Writes one frame and makes sure it leaves the buffers.
pub async fn write_frame_async<W: AsyncWrite + Unpin>(
    output: &mut W,
    payload: &[u8],
) -> io::Result<()> {
    output.write_all(&framed(payload)).await?;
    output.flush().await
}

/// Builds the response for one request frame, or `None` when the connection
/// should close instead.
pub fn respond(service: &Service, frame: &[u8]) -> Option<NativeResponse> {
    if frame == DISCONNECT {
        return None;
    }
    Some(match serde_json::from_slice::<NativeRequest>(frame) {
        Ok(request) => {
            let id = Some(request.id());
            match service.handle_native(request) {
                Ok(data) => NativeResponse::success(id, data),
                Err(error) => NativeResponse::failure(id, &error),
            }
        }
        Err(error) => {
            // A request this app does not know still names itself. Refusing
            // it under that id answers the caller; an id of null would tell
            // it the host itself is in trouble, and a newer extension would
            // give up on an app that is merely older.
            let id = serde_json::from_slice::<serde_json::Value>(frame)
                .ok()
                .and_then(|value| value.get("id").and_then(serde_json::Value::as_u64));
            NativeResponse::failure(
                id,
                &Error::invalid_request(format!(
                    "Ritsu did not understand that request ({error})."
                )),
            )
        }
    })
}

/// The frame a connected browser should receive for an app event, if any.
/// Browsers only hear about jobs; engine and settings events are the
/// window's business. Per the protocol, `data` is always a list of jobs.
pub fn event_frame(topic: &str, payload: &str) -> Option<Vec<u8>> {
    if topic != JOBS_UPDATED {
        return None;
    }
    let job = serde_json::from_str::<serde_json::Value>(payload).ok()?;
    let event = NativeEvent {
        event: "jobs".into(),
        data: serde_json::Value::Array(vec![job]),
    };
    Some(framed(
        serde_json::to_string(&event).unwrap_or_default().as_bytes(),
    ))
}

fn response_bytes(answer: Result<Option<NativeResponse>, tokio::task::JoinError>) -> Vec<u8> {
    match answer {
        Ok(Some(response)) => serde_json::to_string(&response)
            .map(|text| text.into_bytes())
            .unwrap_or_else(|_| SERIALIZATION_FAILED.to_vec()),
        // The browser's host said goodbye: nothing to answer.
        Ok(None) => Vec::new(),
        Err(error) => {
            log::error!("answering the browser failed abruptly: {error}");
            SERIALIZATION_FAILED.to_vec()
        }
    }
}

/// Serves one connection until the browser side goes away.
async fn serve_client(service: Arc<Service>, pipe: NamedPipeServer) {
    // Reading gets its own task so that a read is never abandoned half-way
    // through a frame, which would leave the stream out of step.
    // A split keeps the read half in the reader task and the write half here.
    let (mut reader, mut writer) = tokio::io::split(pipe);
    let (requests, mut incoming) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    tokio::spawn(async move {
        while let Ok(Some(frame)) = read_frame_async(&mut reader).await {
            if requests.send(frame).await.is_err() {
                break;
            }
        }
    });

    let mut events = service.subscribe();
    loop {
        tokio::select! {
            request = incoming.recv() => {
                // `None`: the reader ended, so the browser is gone.
                let Some(bytes) = request else { break };
                let task_service = Arc::clone(&service);
                // Answering may hit the network or the database.
                let answer = tokio::task::spawn_blocking(move || respond(&task_service, &bytes)).await;
                let bytes = response_bytes(answer);
                if bytes.is_empty() || writer.write_all(&framed(&bytes)).await.is_err() {
                    break;
                }
            }
            event = events.recv() => {
                let (topic, payload) = match event {
                    Ok(event) => event,
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                };
                let Some(frame) = event_frame(&topic, &payload) else {
                    continue;
                };
                if writer.write_all(&frame).await.is_err() {
                    break;
                }
            }
        }
    }
}

/// Accepts connections on the pipe forever. Fails only if the pipe cannot be
/// created.
pub async fn serve(service: Arc<Service>, pipe_name: &str) -> io::Result<()> {
    let address = format!(r"\\.\pipe\{}", pipe_name);
    let new_instance = || {
        ServerOptions::new()
            .reject_remote_clients(true)
            .create(&address)
    };
    // A pipe instance accepts exactly one client; after that a fresh one has
    // to be listening for the next.
    let mut server = new_instance()?;
    loop {
        server.connect().await?;
        tokio::spawn(serve_client(Arc::clone(&service), server));
        server = new_instance()?;
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn frames_round_trip() {
        let mut buffer = Vec::new();
        encode_frame(br#"{"id":1}"#, &mut buffer);
        encode_frame("ö".as_bytes(), &mut buffer);
        // Length prefix is little-endian: 8, 0, 0, 0.
        assert_eq!(&buffer[..4], &[8, 0, 0, 0]);

        let mut input = Cursor::new(buffer);
        assert_eq!(read_frame(&mut input).unwrap().unwrap(), br#"{"id":1}"#);
        assert_eq!(read_frame(&mut input).unwrap().unwrap(), "ö".as_bytes());
        assert_eq!(read_frame(&mut input).unwrap(), None);
    }

    #[test]
    fn oversized_and_empty_frames_are_rejected() {
        let mut oversized = Vec::new();
        encode_frame(&[], &mut oversized);
        oversized[..4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(read_frame(&mut Cursor::new(oversized)).is_err());

        assert!(read_frame(&mut Cursor::new(vec![0, 0, 0, 0])).is_err());
    }

    #[test]
    fn truncated_frames_are_an_error_not_a_hang() {
        let mut buffer = Vec::new();
        encode_frame(br#"1234567890"#, &mut buffer);
        buffer.truncate(8);
        let mut input = Cursor::new(buffer);
        assert!(read_frame(&mut input).is_err());
    }

    #[test]
    fn only_job_events_reach_browsers() {
        assert!(event_frame("engine://progress", "{}").is_none());
        assert!(event_frame(JOBS_UPDATED, "not json").is_none());
        let frame = event_frame(JOBS_UPDATED, r#"{"id":7}"#).unwrap();
        let payload = &frame[4..];
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(payload).unwrap(),
            serde_json::json!({ "event": "jobs", "data": [{ "id": 7 }] })
        );
    }

    #[test]
    fn a_disconnect_frame_closes_the_connection_instead_of_answering() {
        let dir = tempfile::TempDir::new().unwrap();
        let service = Service::idle(crate::paths::AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        })
        .unwrap();
        assert!(respond(&service, DISCONNECT).is_none());
        let reply = respond(&service, br#"{"id":3,"type":"show"}"#).unwrap();
        assert!(reply.ok);
        assert_eq!(reply.id, Some(3));
    }

    #[test]
    fn a_request_this_app_does_not_know_is_refused_under_its_id() {
        let dir = tempfile::TempDir::new().unwrap();
        let service = Service::idle(crate::paths::AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        })
        .unwrap();

        let reply = respond(&service, br#"{"id":8,"type":"nonsense"}"#).unwrap();
        assert!(!reply.ok);
        assert_eq!(reply.id, Some(8));

        // With no id to go by, there is nobody to answer.
        let reply = respond(&service, b"not a request").unwrap();
        assert!(!reply.ok);
        assert_eq!(reply.id, None);
    }

    #[test]
    fn a_field_this_app_does_not_know_is_named_in_the_refusal() {
        let dir = tempfile::TempDir::new().unwrap();
        let service = Service::idle(crate::paths::AppPaths {
            roaming: dir.path().join("roaming"),
            local: dir.path().join("local"),
        })
        .unwrap();

        // A newer extension may send a field of the download, or of the
        // request, that this app has never heard of. The refusal names it,
        // which is how the extension knows what to leave out to ask again.
        let reply = respond(
            &service,
            br#"{"id":9,"type":"enqueue","items":[{"url":"https://youtu.be/x","track":null,"nonsense":true}]}"#,
        )
        .unwrap();
        assert!(!reply.ok);
        assert_eq!(reply.id, Some(9));
        let message = reply.error.expect("a refusal says why").message;
        assert!(
            message.starts_with("Ritsu did not understand that request (unknown field `nonsense`, expected one of `url`, `track`"),
            "{message}"
        );

        let reply = respond(
            &service,
            br#"{"id":9,"type":"enqueue","items":[{"url":"https://youtu.be/x","track":null}],"nonsense":true}"#,
        )
        .unwrap();
        assert!(!reply.ok);
        assert_eq!(reply.id, Some(9));
        assert_eq!(
            reply.error.map(|error| error.message),
            Some(
                "Ritsu did not understand that request (unknown field `nonsense`, expected one of `id`, `items`, `batchTitle`)."
                    .to_string()
            )
        );
    }
}
