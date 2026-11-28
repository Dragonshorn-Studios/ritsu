//! Tauri's build script. On Windows it embeds the application manifest
//! (which opts the app into Common Controls v6, visual styles and per-monitor
//! DPI) and the icon, and generates the IPC types for the commands.

fn main() {
    tauri_build::build()
}
