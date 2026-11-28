//! Opening files and folders the way the desktop does.

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

use crate::error::{Error, Result};

/// Opens a file with whatever the user has associated with its type.
pub fn open_in_default_app(path: &Path) -> Result<()> {
    open::that_detached(path)
        .map_err(|error| Error::internal(format!("Could not open {} ({error}).", path.display())))
}

/// Shows a file selected in File Explorer.
pub fn reveal_in_explorer(path: &Path) -> Result<()> {
    if !path.exists() {
        return Err(Error::not_found("That file is no longer in the library."));
    }
    // Explorer always exits with code 1 for `/select`, so its status is not
    // a useful signal. `raw_arg` keeps the quotes around paths with spaces.
    let _ = Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{}\"", path.display()))
        .spawn();
    Ok(())
}
