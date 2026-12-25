//! Spawning console tools without flashing console windows.
//!
//! Ritsu has no console of its own, so a child console program such as
//! yt-dlp would normally get a brand-new one popped up in front of the app.
//! Every child here is started with `CREATE_NO_WINDOW` instead.

use std::io::{BufReader, Read};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::LazyLock;
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;

use crate::error::{Error, Result};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

static ANSI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("valid regex"));

/// A console tool with its streams piped and no console window.
pub fn base_command(exe: &Path) -> Command {
    let mut command = Command::new(exe);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);
    command
}

/// The most useful line of a tool's stderr: its last `ERROR:` message.
pub fn failure_detail(code: Option<i32>, stderr: &str) -> String {
    let message = stderr
        .lines()
        .map(|line| ANSI.replace_all(line, ""))
        .filter_map(|line| {
            let rest = line.trim().strip_prefix("ERROR:")?;
            Some(crate::library::clean_tag_value(rest))
        })
        .next_back()
        .filter(|line| !line.is_empty());
    match (message, code) {
        (Some(message), _) => crate::util::truncate_chars(&message, 400),
        (None, Some(code)) => format!("The tool exited with code {code}."),
        (None, None) => "The tool was terminated.".to_string(),
    }
}

/// Drains a stream on its own thread so a talkative child cannot block on a
/// full pipe, and hands back its text when the child exits.
fn read_all(stream: impl Read + Send + 'static) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut text = String::new();
        let _ = BufReader::new(stream).read_to_string(&mut text);
        text
    })
}

/// Waits for `child`, killing it after `timeout`. Returns its exit code, or
/// `None` when it had to be killed.
fn wait_with_timeout(child: &mut Child, timeout: Duration) -> Option<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.code(),
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => thread::sleep(Duration::from_millis(40)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Runs a tool built with [`base_command`] to completion and returns stdout.
pub fn capture(command: &mut Command, timeout: Duration, what: &str) -> Result<String> {
    let mut child = command
        .spawn()
        .map_err(|e| Error::unavailable(format!("{what}: the tool could not be started ({e}).")))?;
    let stdout = read_all(child.stdout.take().expect("stdout is piped"));
    let stderr = read_all(child.stderr.take().expect("stderr is piped"));
    let code = wait_with_timeout(&mut child, timeout);
    let stderr = stderr.join().unwrap_or_default();
    let Some(code) = code else {
        return Err(Error::unavailable(format!(
            "{what}: the tool did not answer in time."
        )));
    };
    if code != 0 {
        return Err(Error::probe_failed(format!(
            "{what}: {}",
            failure_detail(Some(code), &stderr)
        )));
    }
    Ok(stdout.join().unwrap_or_default())
}

/// What a tool printed, and whether it failed; see [`capture_even_if_failed`].
#[derive(Debug)]
pub struct Unfinished {
    pub stdout: String,
    /// What went wrong, as [`failure_detail`] says it, when the tool failed.
    pub failure: Option<String>,
}

/// Runs a tool and hands back what it printed whether or not it exited
/// well, for one that says most of what it was asked before failing on part
/// of it: a tool that died before saying anything is still an error.
pub fn capture_even_if_failed(
    command: &mut Command,
    timeout: Duration,
    what: &str,
) -> Result<Unfinished> {
    let mut child = command
        .spawn()
        .map_err(|e| Error::unavailable(format!("{what}: the tool could not be started ({e}).")))?;
    let stdout = read_all(child.stdout.take().expect("stdout is piped"));
    let stderr = read_all(child.stderr.take().expect("stderr is piped"));
    let code = wait_with_timeout(&mut child, timeout);
    let stderr = stderr.join().unwrap_or_default();
    let Some(code) = code else {
        return Err(Error::unavailable(format!(
            "{what}: the tool did not answer in time."
        )));
    };
    let stdout = stdout.join().unwrap_or_default();
    if code != 0 && stdout.trim().is_empty() {
        return Err(Error::probe_failed(format!(
            "{what}: {}",
            failure_detail(Some(code), &stderr)
        )));
    }
    Ok(Unfinished {
        stdout,
        failure: (code != 0).then(|| failure_detail(Some(code), &stderr)),
    })
}

/// Starts a process that outlives the caller and inherits none of its
/// streams. Used when the native messaging host has to launch the app: the
/// browser is waiting for the host's own stdout to close.
pub fn spawn_detached(exe: &Path, args: &[&str]) -> Result<()> {
    Command::new(exe)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_detail_prefers_the_last_error_line() {
        let stderr = "WARNING: something\r\n\x1b[0;31mERROR:\x1b[0m Video unavailable\r\n";
        assert_eq!(failure_detail(Some(1), stderr), "Video unavailable");
        assert_eq!(
            failure_detail(Some(2), "no errors here"),
            "The tool exited with code 2."
        );
        assert_eq!(failure_detail(None, ""), "The tool was terminated.");
    }

    #[test]
    fn capture_returns_stdout_and_reports_failures() {
        // `where` is on every Windows machine, prints plain text and uses its
        // exit code to say whether it found anything. It is given half a
        // minute, like PowerShell below: on CI's runner, with the other test
        // starting PowerShell beside it, ten seconds were not always enough.
        let where_exe = Path::new("C:/Windows/System32/where.exe");
        let out = capture(
            base_command(where_exe).arg("where.exe"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap();
        assert!(out.trim().ends_with("where.exe"), "{out}");

        let err = capture(
            base_command(where_exe).arg("no-such-file-ritsu"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap_err();
        assert!(err.message.contains("code 1"), "{}", err.message);
    }

    #[test]
    fn capture_kills_a_hung_tool() {
        // Pinging localhost thirty times takes about half a minute.
        let err = capture(
            base_command(Path::new("C:/Windows/System32/ping.exe")).args(["-n", "30", "127.0.0.1"]),
            Duration::from_millis(300),
            "Test",
        )
        .unwrap_err();
        assert!(err.message.contains("did not answer"));
    }

    #[test]
    fn what_was_printed_is_had_even_when_the_tool_failed() {
        // PowerShell says a word, then exits with 1. (`cmd` reads a quoted
        // program path with `&` in the command in ways of its own.)
        let shell = Path::new("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
        let unfinished = capture_even_if_failed(
            base_command(shell).args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Write-Output said; exit 1",
            ]),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap();
        assert_eq!(unfinished.stdout.trim(), "said");
        assert!(unfinished.failure.is_some());

        // A tool that failed before saying anything is only a failure.
        let where_exe = Path::new("C:/Windows/System32/where.exe");
        let err = capture_even_if_failed(
            base_command(where_exe).arg("no-such-file-ritsu"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap_err();
        assert!(err.message.contains("code 1"), "{}", err.message);

        // One that did well has nothing to say of failures.
        let unfinished = capture_even_if_failed(
            base_command(where_exe).arg("where.exe"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap();
        assert!(unfinished.failure.is_none());
    }
}
