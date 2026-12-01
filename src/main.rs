// Hide the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod db;
mod model;
mod split;
mod store;
mod updater;

fn main() {
    // Started by "Restart to Update": let the old version finish closing first.
    {
        let argv: Vec<String> = std::env::args().collect();
        if let Some(pid) = argv.iter().position(|a| a == "--after-update").and_then(|i| argv.get(i + 1)).and_then(|p| p.parse().ok()) {
            updater::wait_for_previous(pid);
        }
    }
    // Remove the previous version's exe and old downloads.
    updater::cleanup();
    tauri::Builder::default()
        // Restore the saved size/position while the window is still hidden; the page shows
        // it once it's running (no default-size window flashing first).
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::AppState::default())
        .setup(|app| {
            // Safety net: show the window even if the page never signals it's ready.
            use tauri::Manager;
            if let Some(w) = app.get_webview_window("main") {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_connections,
            commands::save_connection,
            commands::delete_connection,
            commands::reorder_connections,
            commands::disconnect,
            commands::test_connection,
            commands::execute,
            commands::modify,
            commands::cancel,
            commands::close_session,
            commands::list_databases,
            commands::list_objects,
            commands::list_columns,
            commands::completion,
            commands::has_password,
            commands::object_ddl,
            commands::app_info,
            commands::odbc_sources,
            commands::pick_database_file,
            commands::open_script,
            commands::save_text,
            commands::export_xlsx,
            commands::query_progress,
            commands::update_status,
            commands::check_for_update,
            commands::restart_to_update,
            commands::open_release_page,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Pear DB")
        .run(|_app, e| {
            // Quitting with a downloaded update: install it so the next launch is the new version.
            if let tauri::RunEvent::Exit = e {
                updater::apply_on_exit();
            }
        });
}
