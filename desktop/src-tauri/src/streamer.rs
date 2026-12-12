use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, State, Window};

const FILE: &str = "streamer-mode.json";

#[derive(Default)]
pub struct StreamerMode(AtomicBool);

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    enabled: bool,
}

fn path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(FILE))
}

fn load<R: Runtime>(app: &AppHandle<R>) -> bool {
    path(app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok())
        .map(|s| s.enabled)
        .unwrap_or(false)
}

fn save<R: Runtime>(app: &AppHandle<R>, enabled: bool) -> Result<(), String> {
    let p = path(app).ok_or("no config folder")?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec(&Saved { enabled }).map_err(|e| e.to_string())?;
    std::fs::write(p, bytes).map_err(|e| e.to_string())
}

fn enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<StreamerMode>()
        .map(|s| s.0.load(Ordering::SeqCst))
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn protect<R: Runtime>(window: &Window<R>, on: bool) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_MONITOR, WDA_NONE,
    };
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    unsafe {
        if !on {
            return SetWindowDisplayAffinity(hwnd, WDA_NONE).map_err(|e| e.to_string());
        }
        SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
            .or_else(|_| SetWindowDisplayAffinity(hwnd, WDA_MONITOR))
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(target_os = "windows"))]
fn protect<R: Runtime>(window: &Window<R>, on: bool) -> Result<(), String> {
    window.set_content_protected(on).map_err(|e| e.to_string())
}

fn apply_all<R: Runtime>(app: &AppHandle<R>, on: bool) -> Result<(), String> {
    let mut failed = None;
    for window in app.webview_windows().into_values() {
        if let Err(e) = protect(&window.as_ref().window(), on) {
            failed = Some(e);
        }
    }
    failed.map_or(Ok(()), Err)
}

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("streamer")
        .setup(|app, _api| {
            app.manage(StreamerMode(AtomicBool::new(load(app))));
            Ok(())
        })
        .on_window_ready(|window| {
            let on = enabled(window.app_handle());
            if on {
                let _ = protect(&window, on);
            }
        })
        .build()
}

pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let on = enabled(app);
    if on {
        let _ = apply_all(app, on);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
    }
}

#[tauri::command]
pub fn get_streamer_mode(state: State<'_, StreamerMode>) -> bool {
    state.0.load(Ordering::SeqCst)
}

#[tauri::command]
pub fn set_streamer_mode<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, StreamerMode>,
    enabled: bool,
) -> Result<(), String> {
    state.0.store(enabled, Ordering::SeqCst);
    apply_all(&app, enabled)?;
    save(&app, enabled)
}
