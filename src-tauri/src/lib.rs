pub mod api;
mod commands;

use api::{AppEvent, AppState, KEYCHAIN_SERVICE};
use pgkrama_core::credentials::default_secret_store;
use pgkrama_core::store::Store;
use std::sync::Arc;
use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager};
use tracing_subscriber::EnvFilter;

fn build_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let app_menu = Submenu::with_items(
        app,
        "pgkrama",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, None)?],
    )?;
    Menu::with_items(app, &[&app_menu, &edit_menu, &window_menu])
}

pub fn handler<R: tauri::Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        commands::connections_list,
        commands::connection_save,
        commands::connection_delete,
        commands::connection_test,
        commands::connection_open,
        commands::connection_close,
        commands::catalog_get,
        commands::catalog_refresh,
        commands::session_open,
        commands::session_close,
        commands::query_run,
        commands::query_fetch_more,
        commands::query_cancel,
        commands::statement_at,
        commands::table_open,
        commands::changes_preview,
        commands::changes_apply,
        commands::history_list,
        commands::history_clear,
        commands::saved_queries_list,
        commands::saved_query_save,
        commands::saved_query_delete,
    ]
}

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn")))
        .init();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_window_state::Builder::default().build());

    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build()).plugin(tauri_plugin_process::init());

    builder
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let store = Arc::new(Store::open(&data_dir.join("pgkrama.db"))?);
            let secrets = default_secret_store(KEYCHAIN_SERVICE)?;

            let handle = app.handle().clone();
            let hook: api::EventHook = Arc::new(move |event| match event {
                AppEvent::SessionStatus(payload) => {
                    let _ = handle.emit("session-status", payload);
                }
                AppEvent::CatalogChanged { connection_id } => {
                    let _ = handle.emit("catalog-changed", connection_id);
                }
            });
            app.manage(AppState::new(store, secrets, hook));
            app.set_menu(build_menu(app.handle())?)?;
            Ok(())
        })
        .invoke_handler(handler())
        .build(tauri::generate_context!())
        .expect("error while building pgkrama")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app.state::<AppState>();
                tauri::async_runtime::block_on(state.close_all());
            }
        });
}
