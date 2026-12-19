#![windows_subsystem = "windows"]
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{
    AppHandle, Manager, State,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use witchup_core::monitor::{Local, Reading};
use witchup_core::{Grant, Image, Item, Summary, history, page, recover, scan};
include!(concat!(env!("OUT_DIR"), "/worker.rs"));
#[cfg(feature = "smoke")]
mod smoke;

#[derive(Default)]
struct Job {
    grant: Option<Grant>,
    last: Option<Summary>,
    sequence: u64,
    paused: bool,
    quitting: bool,
    failure: bool,
}
struct Desktop {
    monitor: Mutex<Local>,
    dir: PathBuf,
    job: Mutex<Job>,
}
#[tauri::command]
fn start_local(state: State<Arc<Desktop>>, window: tauri::WebviewWindow) -> Option<u64> {
    if window.label() != "main" || !window.is_visible().ok()? {
        return None;
    }
    Some(state.monitor.lock().ok()?.start())
}
#[tauri::command]
fn read_local(
    state: State<Arc<Desktop>>,
    window: tauri::WebviewWindow,
    generation: u64,
) -> Option<Reading> {
    if window.label() != "main" || !window.is_visible().ok()? {
        return None;
    }
    state.monitor.lock().ok()?.read(generation)
}
#[tauri::command]
fn stop_local(state: State<Arc<Desktop>>, generation: u64) {
    if let Ok(mut local) = state.monitor.lock() {
        local.end(generation)
    }
}
#[derive(Serialize)]
struct View {
    busy: bool,
    paused: bool,
    sequence: u64,
    progress: Option<Summary>,
    failure: bool,
    ready: bool,
}

#[tauri::command]
fn snapshot(state: State<Arc<Desktop>>) -> View {
    #[cfg(feature = "smoke")]
    smoke::READY.store(true, std::sync::atomic::Ordering::Release);
    let job = state.job.lock().unwrap();
    View {
        busy: job.grant.is_some(),
        paused: job.paused,
        progress: job.last.clone(),
        sequence: job.sequence,
        failure: job.failure,
        ready: PIN.is_some() && cfg!(debug_assertions),
    }
}
#[tauri::command]
async fn scans(state: State<'_, Arc<Desktop>>) -> Result<Vec<Summary>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        history(&dir).map_err(|_| "无法读取本机历史".into())
    })
    .await
    .map_err(|_| "历史读取中断")?
}
#[tauri::command]
async fn results(
    state: State<'_, Arc<Desktop>>,
    id: i64,
    filter: String,
    offset: u32,
) -> Result<Vec<Item>, String> {
    let dir = state.dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        page(&dir, id, &filter, offset).map_err(|_| "索引不可用，请重新扫描".into())
    })
    .await
    .map_err(|_| "结果读取中断")?
}
#[tauri::command]
async fn pick_scan(state: State<'_, Arc<Desktop>>, hash: bool) -> Result<bool, String> {
    // Release builds stay closed until the distribution signature policy is available.
    if !cfg!(debug_assertions) {
        return Err("尚未验证发布签名".into());
    }
    let image = Image {
        path: std::env::current_exe()
            .map_err(|_| "无法定位程序")?
            .with_file_name("witchup-file-worker.exe"),
        digest: PIN.ok_or("缺少匹配的文件组件")?,
    };
    let Some(folder) = rfd::AsyncFileDialog::new()
        .set_title("选择本次允许扫描的本地目录")
        .pick_folder()
        .await
    else {
        return Ok(false);
    };
    let grant = Grant::local(folder.path(), std::slice::from_ref(&state.dir), hash)
        .map_err(|_| "无法读取该位置，或该目录受保护")?;
    {
        let mut j = state.job.lock().unwrap();
        if j.quitting || j.paused || j.grant.is_some() {
            return Err("当前无法开始新扫描".into());
        }
        j.grant = Some(grant.clone());
        j.sequence += 1;
        j.last = None;
        j.failure = false;
    }
    let desktop = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let res = scan(&desktop.dir, &image, &grant, |s| {
            let mut j = desktop.job.lock().unwrap();
            if grant.active() {
                j.last = Some(s.clone());
                j.sequence += 1
            }
        });
        let mut j = desktop.job.lock().unwrap();
        j.failure = res.is_err() && grant.active();
        j.grant = None;
        j.last = None;
        j.sequence += 1;
    });
    Ok(true)
}
fn stop(d: &Desktop) {
    let mut j = d.job.lock().unwrap();
    if let Some(g) = &j.grant {
        g.revoke();
        j.sequence += 1;
    }
}
#[tauri::command]
fn cancel(state: State<Arc<Desktop>>) {
    stop(&state)
}
fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
fn main() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .setup(|app| {
            #[cfg(feature = "smoke")]
            let tmp = tempfile::tempdir()?;
            #[cfg(feature = "smoke")]
            let dir = tmp.path().join("state");
            #[cfg(not(feature = "smoke"))]
            let dir = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            recover(&dir).map_err(std::io::Error::other)?;
            app.manage(Arc::new(Desktop {
                monitor: Mutex::default(),
                dir,
                job: Mutex::default(),
            }));
            let item = |id, text| MenuItem::with_id(app, id, text, true, None::<&str>);
            let open = item("open", "打开 Witchup")?;
            let pause = item("pause", "暂停或恢复新扫描")?;
            let cancel = item("cancel", "取消当前扫描")?;
            let quit = item("exit", "退出 Witchup")?;
            let menu = Menu::with_items(app, &[&open, &pause, &cancel, &quit])?;
            TrayIconBuilder::with_id("witchup")
                .tooltip("Witchup")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show(tray.app_handle())
                    }
                })
                .on_menu_event(|app, event| {
                    let d = app.state::<Arc<Desktop>>();
                    match event.id().as_ref() {
                        "open" => show(app),
                        "cancel" => stop(&d),
                        "pause" => {
                            let mut j = d.job.lock().unwrap();
                            j.paused = !j.paused;
                            j.sequence += 1;
                        }
                        "exit" => {
                            let busy = d.job.lock().unwrap().grant.is_some();
                            if busy
                                && rfd::MessageDialog::new()
                                    .set_title("退出 Witchup")
                                    .set_description("退出会取消当前扫描，并保留上次完成的结果。")
                                    .set_buttons(rfd::MessageButtons::OkCancel)
                                    .show()
                                    != rfd::MessageDialogResult::Ok
                            {
                                return;
                            }
                            d.job.lock().unwrap().quitting = true;
                            stop(&d);
                            let app = app.clone();
                            std::thread::spawn(move || {
                                while app
                                    .state::<Arc<Desktop>>()
                                    .job
                                    .lock()
                                    .unwrap()
                                    .grant
                                    .is_some()
                                {
                                    std::thread::sleep(std::time::Duration::from_millis(50))
                                }
                                app.exit(0);
                            });
                        }
                        _ => (),
                    }
                })
                .build(app)?;
            #[cfg(feature = "smoke")]
            smoke::start(app.handle().clone(), tmp);
            Ok(())
        })
        .on_window_event(|w, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Some(state) = w.try_state::<Arc<Desktop>>()
                    && let Ok(mut local) = state.monitor.lock()
                {
                    local.stop()
                }
                let _ = w.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            snapshot,
            scans,
            results,
            pick_scan,
            cancel,
            start_local,
            read_local,
            stop_local
        ])
        .run(tauri::generate_context!());
    if result.is_err() {
        rfd::MessageDialog::new()
            .set_title("Witchup 无法启动")
            .set_description("请检查 WebView2 运行时及本机数据目录是否可用。")
            .show();
    }
}
