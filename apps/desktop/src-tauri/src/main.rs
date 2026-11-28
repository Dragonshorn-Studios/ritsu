// Prevents an extra console window on Windows in release, and in debug too:
// a browser launches this very exe as its native messaging host, and a
// console would both flash and get in the way of the host's stdio.
#![windows_subsystem = "windows"]

//! Ritsu's entry point. One executable plays three roles, decided by how it
//! was launched:
//!
//! * started by the user: the desktop app;
//! * started by a browser as its native messaging host: a relay between the
//!   browser's stdio and the running app (see `ritsu_core::native_host`);
//! * started with `--cli`: headless commands for development.

mod app;
mod commands;
mod updater;

use std::ffi::OsString;

use ritsu_core::ids::IDS;

fn main() {
    let args: Vec<OsString> = std::env::args_os().collect();

    if ritsu_core::native_host::is_host_invocation(&args) {
        let code = tauri::async_runtime::block_on(ritsu_core::native_host::run(&IDS.pipe_name));
        std::process::exit(code);
    }

    let words: Vec<String> = args
        .iter()
        .skip(1)
        .filter_map(|arg| arg.to_str().map(str::to_string))
        .collect();
    if words.first().map(String::as_str) == Some("--cli") {
        std::process::exit(ritsu_core::cli::run(&words[1..]));
    }

    app::run();
}
