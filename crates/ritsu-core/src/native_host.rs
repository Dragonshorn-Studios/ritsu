//! The browser's native messaging host.
//!
//! Chrome and Firefox start `ritsu.exe` themselves when the extension opens a
//! port, passing the caller's identity on the command line. In that mode the
//! exe does not open a window: it relays length-prefixed JSON frames between
//! the browser's stdin/stdout and the running app's named pipe, starting the
//! app first if it is not running.

use std::ffi::OsString;
use std::io::{self, Write};
use std::time::{Duration, Instant};

use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};

use crate::ids;
use crate::ipc::{framed, read_frame_async, write_frame_async, DISCONNECT};
use crate::process;

/// The app is normally already running; launching it is only a fallback.
const LAUNCH_AFTER: Duration = Duration::from_millis(600);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const RETRY_EVERY: Duration = Duration::from_millis(150);
/// How long the app gets to hang up after the browser has gone.
const HANGUP_GRACE: Duration = Duration::from_secs(2);

/// Told to the extension when the app cannot be reached at all.
const UNAVAILABLE: &[u8] = br#"{"id":null,"ok":false,"error":{"code":"unavailable","message":"Ritsu is not running and could not be started. Open Ritsu, then try again."}}"#;

/// Whether this process was started by a browser rather than by the user.
/// Chrome passes the extension's origin, Firefox the path of its manifest.
pub fn is_host_invocation(args: &[OsString]) -> bool {
    let Some(first) = args.get(1).and_then(|arg| arg.to_str()) else {
        return false;
    };
    let firefox_manifest = ids::firefox_manifest_file_name();
    first.starts_with("chrome-extension://")
        || first
            .to_ascii_lowercase()
            .ends_with(&firefox_manifest.to_ascii_lowercase())
}

/// Relays between the browser's stdio and the app's pipe. Returns a process
/// exit code.
pub async fn run(pipe_name: &str) -> i32 {
    let address = format!(r"\\.\pipe\{}", pipe_name);
    let started = Instant::now();
    let mut launched = false;
    let pipe = loop {
        match ClientOptions::new().open(&address) {
            Ok(pipe) => break pipe,
            Err(_) => {
                if !launched && started.elapsed() >= LAUNCH_AFTER {
                    launched = true;
                    launch_app();
                }
                if started.elapsed() >= CONNECT_TIMEOUT {
                    let _ = io::stdout()
                        .write_all(&framed(UNAVAILABLE))
                        .and_then(|()| io::stdout().flush());
                    return 1;
                }
                tokio::time::sleep(RETRY_EVERY).await;
            }
        }
    };
    relay(pipe).await
}

/// Starts the app without passing on this process's streams. The browser is
/// waiting for this process's stdout to close; a child that inherited it
/// would keep the port half-open forever.
fn launch_app() {
    match std::env::current_exe() {
        Ok(exe) => {
            if let Err(error) = process::spawn_detached(&exe, &[]) {
                log::error!("could not start the app from the native host: {error}");
            }
        }
        Err(error) => log::error!("could not find the app's own executable: {error}"),
    }
}

async fn relay(pipe: NamedPipeClient) -> i32 {
    let (mut from_app, mut to_app) = tokio::io::split(pipe);

    // Browser -> app. Ends when the browser closes the popup.
    let from_browser = tokio::spawn(async move {
        let mut input = tokio::io::stdin();
        loop {
            match read_frame_async(&mut input).await {
                Ok(Some(frame)) => {
                    if write_frame_async(&mut to_app, &frame).await.is_err() {
                        return;
                    }
                }
                Ok(None) | Err(_) => {
                    // Tell the app this client is gone so it can close its
                    // end: this process keeps its own pipe handle open.
                    let _ = write_frame_async(&mut to_app, DISCONNECT).await;
                    return;
                }
            }
        }
    });

    // App -> browser.
    let mut to_browser = tokio::spawn(async move {
        let mut out = tokio::io::stdout();
        while let Ok(Some(frame)) = read_frame_async(&mut from_app).await {
            if write_frame_async(&mut out, &frame).await.is_err() {
                break;
            }
        }
    });

    // The host is done when the app hangs up. When the browser goes first,
    // the app gets a moment to do so before the host exits on its own.
    tokio::select! {
        _ = &mut to_browser => {}
        _ = from_browser => {
            let _ = tokio::time::timeout(HANGUP_GRACE, to_browser).await;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[test]
    fn recognises_how_each_browser_launches_the_host() {
        assert!(is_host_invocation(&args(&[
            "ritsu.exe",
            "chrome-extension://pmjjiiomgboaakoalafabipmcolapjjb/",
            "--parent-window=1234"
        ])));
        assert!(is_host_invocation(&args(&[
            "ritsu.exe",
            "C:\\Users\\me\\AppData\\Local\\Ritsu\\native-host\\info.dragonshorn.ritsu.host.firefox.json",
            "ritsu@dragonshorn.info"
        ])));
    }

    #[test]
    fn an_ordinary_launch_is_not_a_host_invocation() {
        assert!(!is_host_invocation(&args(&["ritsu.exe"])));
        assert!(!is_host_invocation(&args(&[
            "ritsu.exe",
            "--cli",
            "probe",
            "https://youtu.be/x"
        ])));
        assert!(!is_host_invocation(&args(&["ritsu.exe", "C:\\notes.json"])));
    }
}
