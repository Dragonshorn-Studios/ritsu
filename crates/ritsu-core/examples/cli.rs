//! Headless entry point for the same commands as `ritsu --cli`, without
//! building the Tauri app:
//! `cargo run -p ritsu-core --example cli -- engine-setup`

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(ritsu_core::cli::run(&args));
}
