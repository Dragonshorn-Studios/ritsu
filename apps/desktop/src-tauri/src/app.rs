//! Building the Tauri app: plugins, window effects, and the wiring between
//! the window, the browser bridge and the core.

use std::sync::Arc;

use ritsu_core::accent;
use ritsu_core::ids::IDS;
use ritsu_core::model::JobStatus;
use ritsu_core::paths::AppPaths;
use ritsu_core::service::{Hooks, JobHook, Service, WindowHook};
use tauri::window::{Effect, EffectsBuilder};
use tauri::{Emitter, Manager, Theme, WebviewWindow};
use tauri_plugin_notification::NotificationExt;

use crate::{commands, updater};

pub const MAIN_WINDOW: &str = "main";

pub fn run() {
    let paths = AppPaths::detect().expect("Windows did not say where Ritsu may keep its data");
    let log_dir = paths.log_dir();
    let service = Service::init(paths).expect("Ritsu could not prepare its data folders");

    tauri::Builder::default()
        .manage(service.clone())
        // Must be the first plugin: it decides whether this is a second
        // instance and hands its arguments to the one already running.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                        path: log_dir,
                        file_name: Some("ritsu".into()),
                    }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Webview),
                ])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::probe,
            commands::find_original_artists,
            commands::lookup_track,
            commands::lookup_release,
            commands::lookup_album,
            commands::lookup_album_release,
            commands::lookup_release_group,
            commands::enqueue,
            commands::enqueue_playlist,
            commands::list_jobs,
            commands::cancel_job,
            commands::retry_job,
            commands::retry_jobs,
            commands::remove_job,
            commands::remove_jobs,
            commands::clear_history,
            commands::reconcile_history,
            commands::open_job_file,
            commands::reveal_job_file,
            commands::get_player_status,
            commands::get_settings,
            commands::save_settings,
            commands::get_engine_status,
            commands::engine_install,
            commands::engine_check_updates,
            commands::youtube_diagnostics,
            commands::pot_status,
            commands::pot_install_plugin,
            commands::pot_install_server,
            commands::pot_start,
            commands::pot_stop,
            commands::pot_ping,
            commands::youtube_check_cookies_file,
            commands::youtube_test_setup,
            commands::whats_new_status,
            commands::whats_new_mark_seen,
            commands::library_scan,
            commands::library_album,
            commands::library_cover,
            commands::library_set_cover,
            commands::library_edit_album,
            commands::library_reorder,
            commands::library_write_tags,
            commands::library_mark_covers,
            commands::open_file,
            commands::reveal_file,
            commands::open_library_folder,
            commands::get_registration,
            commands::register_browser,
            commands::unregister_browser,
            commands::set_theme_mode,
            updater::update_check,
            updater::update_install,
        ])
        .setup(move |app| setup(app, service))
        .build(tauri::generate_context!())
        .expect("error while building Ritsu")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(service) = app_handle.try_state::<Arc<Service>>() {
                    service.shutdown();
                }
            }
        });
}

/// What a core event carries, as the window takes it: its JSON, or nothing
/// for a topic that says only that something changed, as jobs being added
/// or removed does. The window has to hear that one too, or its lists go on
/// showing what no longer exists.
fn event_payload(payload: &str) -> serde_json::Result<serde_json::Value> {
    if payload.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str(payload)
}

fn setup(app: &mut tauri::App, service: Arc<Service>) -> Result<(), Box<dyn std::error::Error>> {
    service.set_version(app.package_info().version.to_string());

    // Core events reach the window as parsed JSON objects, or as nothing
    // where a topic only says that something changed.
    let emitter = app.handle().clone();
    service.set_adapter(Arc::new(move |topic, payload| {
        match event_payload(payload) {
            Ok(value) => {
                let _ = emitter.emit(topic, value);
            }
            Err(_) => log::error!("event {topic} carried invalid JSON"),
        }
    }));

    let show: WindowHook = {
        let handle = app.handle().clone();
        Arc::new(move || focus_main(&handle))
    };
    let finished: JobHook = {
        let handle = app.handle().clone();
        Arc::new(move |job| notify(&handle, job))
    };
    service.set_hooks(Hooks {
        show_window: Some(show),
        job_finished: Some(finished),
    });

    let window = app
        .get_webview_window(MAIN_WINDOW)
        .ok_or("the main window is missing from the Tauri config")?;
    apply_backdrop(&window, None)?;

    // The browser bridge. If the pipe cannot be opened, only the extension is
    // affected, so the app carries on.
    let pipe = IDS.pipe_name.clone();
    let bridge = Arc::clone(&service);
    tauri::async_runtime::spawn(async move {
        if let Err(error) = ritsu_core::ipc::serve(bridge, &pipe).await {
            log::error!("the browser extension cannot connect to this instance: {error}");
        }
    });

    // Keep the browsers pointing at the exe that is really running, whether
    // that is an installed build or `tauri dev`.
    if service.settings().auto_register_host {
        match service.register_browser_integration() {
            Ok(status) => log::info!(
                "browser integration: {}",
                if status.registered {
                    "registered".to_string()
                } else {
                    format!("incomplete ({})", status.problems.join(" "))
                }
            ),
            Err(error) => log::warn!("could not register the browser integration: {error}"),
        }
    }

    // Saved settings that ask for the built-in PO Token server have it started
    // now, with the app, so that the first lookup does not wait for it. Here
    // and not when the service is built: a second launch of Ritsu comes this
    // far only as the one instance there is, and a server it started would
    // outlive it.
    service.start_po_token_server();

    Ok(())
}

/// Gives the window its translucent backdrop. `None` follows the system
/// theme; an explicit theme forces the material to match it.
pub fn apply_backdrop(window: &WebviewWindow, theme: Option<Theme>) -> ritsu_core::Result<()> {
    let effect = if accent::supports_mica() {
        match theme {
            Some(Theme::Dark) => Effect::MicaDark,
            Some(Theme::Light) => Effect::MicaLight,
            // `Theme` may gain variants; the plain material suits any of them.
            _ => Effect::Mica,
        }
    } else if accent::supports_acrylic() {
        Effect::Acrylic
    } else {
        // Nothing to show through; the window paints a solid background.
        return Ok(());
    };
    window
        .set_effects(EffectsBuilder::new().effect(effect).build())
        .map_err(|error| {
            ritsu_core::Error::internal(format!("Could not apply the window backdrop: {error}"))
        })
}

/// Brings the main window back and to the front.
pub fn focus_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn notify(app: &tauri::AppHandle, job: &ritsu_core::model::Job) {
    let (title, body) = match job.status {
        JobStatus::Done => (
            "Download finished",
            format!("{} – {}", job.track.artist, job.track.title),
        ),
        JobStatus::Failed => ("A download failed", job.track.title.clone()),
        _ => return,
    };
    if let Err(error) = app.notification().builder().title(title).body(body).show() {
        // Toasts need an installed app with a Start Menu entry; in `tauri
        // dev` they are simply unavailable.
        log::debug!("no toast shown: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::event_payload;
    use serde_json::json;

    #[test]
    fn an_event_that_says_only_that_something_changed_is_told_to_the_window() {
        // As "jobs were added or removed" does: the window fetches its lists afresh.
        assert_eq!(event_payload("").unwrap(), json!(null));
        // What a job says of itself comes as it was.
        let job = event_payload(r#"{"id":7,"status":"done"}"#).unwrap();
        assert_eq!(job, json!({ "id": 7, "status": "done" }));
        // What is not JSON and not nothing is no event to pass on.
        assert!(event_payload("{").is_err());
    }

    #[test]
    fn the_built_in_server_is_started_with_the_app() {
        // The setup needs a window and the browser's bridge, so it cannot be
        // run here: its text is read instead. Saved settings that ask for the
        // built-in PO Token server have it started there, or the first lookup
        // waits for it as it used to.
        let source = include_str!("app.rs");
        let setup = source
            .split("fn setup(app: &mut tauri::App")
            .nth(1)
            .expect("the setup, as it is declared");
        let body = setup.split_once('{').expect("the setup's body").1;
        let end = body.find("\n}\n").expect("the setup's end");
        assert!(
            body[..end].contains("service.start_po_token_server();"),
            "the setup no longer starts the built-in PO Token server"
        );
    }
}
