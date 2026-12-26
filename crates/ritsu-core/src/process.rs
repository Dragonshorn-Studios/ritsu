//! Spawning console tools without flashing console windows.
//!
//! Ritsu has no console of its own, so a child console program such as
//! yt-dlp would normally get a brand-new one popped up in front of the app.
//! Every child here is started with `CREATE_NO_WINDOW` instead.

use std::io::Read;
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

/// Whether a line of a tool's stderr is one it wrote in error.
fn is_in_error(line: &str) -> bool {
    ANSI.replace_all(line, "")
        .trim_start()
        .starts_with("ERROR:")
}

/// What a line of a tool's stderr says in error, when it is an `ERROR:` line
/// that says something: without colour codes, and on one line.
fn in_error(line: &str) -> Option<String> {
    let said =
        crate::library::clean_tag_value(ANSI.replace_all(line, "").trim().strip_prefix("ERROR:")?);
    (!said.is_empty()).then_some(said)
}

/// A line of a tool's stderr as it said it: without colour codes, and on one
/// line.
fn plain(line: &str) -> String {
    crate::library::clean_tag_value(&ANSI.replace_all(line, ""))
}

/// The `ERROR:` lines of a tool's stderr, as it said them.
fn error_lines(stderr: &str) -> impl DoubleEndedIterator<Item = String> + '_ {
    stderr.lines().filter_map(in_error)
}

/// The most useful line of a tool's stderr: its last `ERROR:` message, or,
/// when it said none and the tool exited with a code, the last line of
/// whatever else it wrote, which is where a program that crashed says why.
/// Either is kept to 400 characters, as a tool's output is not Ritsu's to
/// say at length.
pub fn failure_detail(code: Option<i32>, stderr: &str) -> String {
    if let Some(message) = error_lines(stderr).next_back() {
        return crate::util::truncate_chars(&message, 400);
    }
    // An `ERROR:` line that says nothing is no reason wherever it stands.
    let last = stderr
        .lines()
        .filter(|line| !is_in_error(line))
        .map(plain)
        .rfind(|line| !line.is_empty());
    match (code, last) {
        (Some(code), Some(last)) => format!(
            "The tool exited with code {code}: {}",
            crate::util::truncate_chars(&last, 400)
        ),
        (Some(code), None) => format!("The tool exited with code {code}."),
        (None, _) => "The tool was terminated.".to_string(),
    }
}

/// What a tool wrote to a stream, as text. It is read as UTF-8 when it is
/// that, and otherwise in the machine's own code page, in which a Python
/// program writes to a pipe unless it is asked for another; yt-dlp is asked
/// for UTF-8, and an engine that is not is read all the same. Read as UTF-8
/// there, one accented letter would cost the whole message: a byte that is
/// not UTF-8 is an error, and the text comes back as nothing.
pub fn text_of(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(not_utf8) => ansi_text(not_utf8.as_bytes()),
    }
}

/// What a tool wrote in the machine's own code page, as text. A sequence
/// the page makes nothing of is read as Windows reads it, with no word of
/// it: nothing is left out for one such byte in a stream.
fn ansi_text(bytes: &[u8]) -> String {
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            flags: u32,
            bytes: *const u8,
            len: i32,
            wide: *mut u16,
            wide_len: i32,
        ) -> i32;
    }
    const CP_ACP: u32 = 0;
    let len = i32::try_from(bytes.len()).unwrap_or(i32::MAX);
    // SAFETY: `bytes.as_ptr()` is valid for `len` bytes, and the wide
    // string is either not asked for or as long as the first call said it
    // takes.
    let wide_len =
        unsafe { MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, std::ptr::null_mut(), 0) };
    if wide_len <= 0 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let mut wide = vec![0u16; wide_len as usize];
    let written =
        unsafe { MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, wide.as_mut_ptr(), wide_len) };
    if written != wide_len {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    String::from_utf16(&wide).unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned())
}

/// Drains a stream on its own thread so a talkative child cannot block on a
/// full pipe, and hands back its bytes when the child exits.
pub fn read_all(mut stream: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        // What was read is worth passing on, and the reading's being cut
        // short is worth knowing.
        if let Err(error) = stream.read_to_end(&mut bytes) {
            log::warn!("a tool's output could not be read whole: {error}");
        }
        bytes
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
    let stderr = text_of(stderr.join().unwrap_or_default());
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
    Ok(text_of(stdout.join().unwrap_or_default()))
}

/// What a tool printed, and whether it failed; see [`capture_even_if_failed`].
#[derive(Debug)]
pub struct Unfinished {
    pub stdout: String,
    /// What went wrong, as [`failure_detail`] says it, when the tool failed.
    pub failure: Option<String>,
    /// Each `ERROR:` line the tool wrote, in the order it wrote them: what it
    /// said of each part of what it was asked that it could not do.
    pub errors: Vec<String>,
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
    let stderr = text_of(stderr.join().unwrap_or_default());
    let Some(code) = code else {
        return Err(Error::unavailable(format!(
            "{what}: the tool did not answer in time."
        )));
    };
    let stdout = text_of(stdout.join().unwrap_or_default());
    let errors = error_lines(&stderr).collect();
    if code != 0 && stdout.trim().is_empty() {
        return Err(Error::probe_failed(format!(
            "{what}: {}",
            failure_detail(Some(code), &stderr)
        )));
    }
    Ok(Unfinished {
        stdout,
        failure: (code != 0).then(|| failure_detail(Some(code), &stderr)),
        errors,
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
    use std::fs;

    use super::*;

    #[test]
    fn failure_detail_prefers_the_last_error_line() {
        let stderr = "WARNING: something\r\n\x1b[0;31mERROR:\x1b[0m Video unavailable\r\n";
        assert_eq!(failure_detail(Some(1), stderr), "Video unavailable");
        // The last of several, whatever comes after it.
        assert_eq!(
            failure_detail(Some(1), "ERROR: One\r\nERROR: Two\r\n[download] 100%\r\n"),
            "Two"
        );
        // None in error: the last line of anything else it wrote, which is
        // where a program that crashed says why, as a traceback does; said
        // without its colour codes and on one line.
        assert_eq!(
            failure_detail(Some(2), "no errors here"),
            "The tool exited with code 2: no errors here"
        );
        assert_eq!(
            failure_detail(Some(2), "first\r\nlast\r\n"),
            "The tool exited with code 2: last"
        );
        assert_eq!(
            failure_detail(
                Some(1),
                "Traceback (most recent call last):\n  File \"yt_dlp\", line 1\n\x1b[31mKeyError:\x1b[0m 'id'\rframe= 1\r\n"
            ),
            "The tool exited with code 1: KeyError: 'id' frame= 1"
        );
        // An `ERROR:` line that says nothing is no reason: the line before
        // it is kept.
        assert_eq!(
            failure_detail(Some(1), "why\r\nERROR:\r\n"),
            "The tool exited with code 1: why"
        );
        // Neither is kept whole past 400 characters, counted as characters
        // and not as bytes.
        let long = "\u{e9}".repeat(450);
        assert_eq!(
            failure_detail(Some(1), &format!("ERROR: {long}"))
                .chars()
                .count(),
            400
        );
        assert_eq!(
            failure_detail(Some(1), &format!("{long}\n"))
                .chars()
                .count(),
            "The tool exited with code 1: ".chars().count() + 400
        );
        assert_eq!(
            failure_detail(Some(2), " \r\n"),
            "The tool exited with code 2."
        );
        // A tool Ritsu killed is said as that, whatever it had written.
        assert_eq!(
            failure_detail(None, "SomeError: why\n"),
            "The tool was terminated."
        );
        assert_eq!(failure_detail(None, ""), "The tool was terminated.");
    }

    /// Text as a program of this machine writes it to a pipe when it does
    /// not write UTF-8: in the machine's own code page, as yt-dlp does.
    fn as_a_program_writes(text: &str) -> Vec<u8> {
        #[link(name = "kernel32")]
        extern "system" {
            fn WideCharToMultiByte(
                code_page: u32,
                flags: u32,
                wide: *const u16,
                wide_len: i32,
                bytes: *mut u8,
                len: i32,
                default: *const u8,
                used: *mut i32,
            ) -> i32;
        }
        let wide: Vec<u16> = text.encode_utf16().collect();
        // SAFETY: `wide` holds `wide.len()` units, and the bytes are either
        // not asked for or as many as the call said it takes.
        let len = unsafe {
            WideCharToMultiByte(
                0,
                0,
                wide.as_ptr(),
                wide.len() as i32,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
                std::ptr::null_mut(),
            )
        };
        let mut bytes = vec![0; len.max(0) as usize];
        // SAFETY: as above, with room for `len` bytes.
        unsafe {
            WideCharToMultiByte(
                0,
                0,
                wide.as_ptr(),
                wide.len() as i32,
                bytes.as_mut_ptr(),
                len,
                std::ptr::null(),
                std::ptr::null_mut(),
            );
        }
        bytes
    }

    #[test]
    fn what_a_tool_wrote_is_read_whatever_code_page_it_wrote_in() {
        // UTF-8 is taken as it is.
        assert_eq!(text_of("Lumi\u{e8}re".as_bytes().to_vec()), "Lumi\u{e8}re");
        // The yt-dlp of 2026-12-26, a Python program, wrote to a pipe in the
        // machine's own code page. On a machine whose page is 1252, the
        // apostrophe of YouTube's "you\u{2019}re" came as the one byte 0x92,
        // which is not UTF-8, and reading it as UTF-8 cost the whole message.
        // yt-dlp is asked for UTF-8 since; an engine that is not is read all
        // the same.
        let written = as_a_program_writes("you\u{2019}re");
        assert_eq!(text_of(written.clone()), "you\u{2019}re");
        // Where the machine's page is not UTF-8, it is read as that page. On
        // a machine whose page is UTF-8 itself nothing else can be written,
        // and that reading is not exercised.
        if written.len() != "you\u{2019}re".len() {
            assert!(String::from_utf8(written.clone()).is_err());
            assert_eq!(ansi_text(&written), "you\u{2019}re");
        }
    }

    #[test]
    fn a_tool_s_reason_is_kept_whatever_code_page_it_wrote_in() {
        // A tool that writes two error lines, the second with that apostrophe
        // in it, and fails: `type` gives a file's bytes as they are. The file
        // is named without its path: its folder is the command's, and `cmd`
        // takes a command line apart that has quotes in it besides the ones
        // around its own name. `cmd`'s own path is spelled as Windows spells
        // it, since `cmd` looks for `/c` anywhere in its whole command line,
        // inside a word too: in `.../cmd.exe` it would find one. It is asked
        // not to run what the machine's registry tells it to at every start,
        // which could write to either stream.
        let dir = tempfile::TempDir::new().unwrap();
        let first = "ERROR: Asking for a preview\r\n";
        let last = "ERROR: Sign in to confirm you\u{2019}re not a bot\r\n";
        let said = [first.as_bytes(), as_a_program_writes(last).as_slice()].concat();
        fs::write(dir.path().join("said.txt"), said).unwrap();
        let whole = format!("{first}{last}");
        let tool = |asked: &str| {
            let mut command = base_command(Path::new(r"C:\Windows\System32\cmd.exe"));
            command.current_dir(dir.path());
            command.raw_arg(asked);
            command
        };

        // To its error stream, and failing: the last line it said in error.
        let err = capture(
            &mut tool("/d /c type said.txt 1>&2 & exit 1"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap_err();
        assert_eq!(
            err.message,
            "Test: Sign in to confirm you\u{2019}re not a bot"
        );

        // To its standard output, and ending well: read the same way.
        let out = capture(
            &mut tool("/d /c type said.txt"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap();
        assert_eq!(out, whole);
        // Nothing failed, and nothing was said in error.
        let unfinished = capture_even_if_failed(
            &mut tool("/d /c type said.txt"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap();
        assert_eq!(unfinished.stdout, whole);
        assert_eq!(unfinished.errors, Vec::<String>::new());
        assert_eq!(unfinished.failure, None);

        // To both streams, with something on its standard output: each line
        // it said in error is kept, in its order, and the last is the failure.
        let unfinished = capture_even_if_failed(
            &mut tool("/d /c type said.txt 1>&2 & type said.txt & exit 1"),
            Duration::from_secs(30),
            "Test",
        )
        .unwrap();
        assert_eq!(unfinished.stdout, whole);
        assert_eq!(
            unfinished.errors,
            [
                "Asking for a preview",
                "Sign in to confirm you\u{2019}re not a bot"
            ]
        );
        assert_eq!(
            unfinished.failure.as_deref(),
            Some("Sign in to confirm you\u{2019}re not a bot")
        );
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
