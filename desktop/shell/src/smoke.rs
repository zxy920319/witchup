//! Opt-in desktop smoke binary. Only synthetic directories, with a bounded lifetime.
use super::*;
use std::{
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
pub static READY: AtomicBool = AtomicBool::new(false);
fn until(test: impl Fn() -> bool) -> bool {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(12) {
        if test() {
            return true;
        }
        thread::sleep(Duration::from_millis(50))
    }
    false
}
pub fn start(app: AppHandle, tmp: tempfile::TempDir) {
    thread::spawn(move || {
        let code = exercise(&app, &tmp).unwrap_or(79);
        drop(tmp);
        app.exit(code);
    });
}
fn exercise(app: &AppHandle, tmp: &tempfile::TempDir) -> witchup_core::Result<i32> {
    if std::env::args().any(|a| a == "--second") {
        return Ok(71);
    }
    if !until(|| READY.load(Ordering::Acquire)) {
        return Ok(72);
    }
    let Some(w) = app.get_webview_window("main") else {
        return Ok(73);
    };
    let state = app.state::<Arc<Desktop>>();
    if app.tray_by_id("witchup").is_none() {
        return Ok(74);
    }
    let generation = state.monitor.lock().unwrap().start();
    if state.monitor.lock().unwrap().read(generation).is_none() {
        return Ok(80);
    }
    w.close()?;
    if !until(|| matches!(w.is_visible(), Ok(false))) {
        return Ok(75);
    }
    if state.monitor.lock().unwrap().read(generation).is_some() {
        return Ok(81);
    }
    let root = tmp.path().join("sample");
    std::fs::create_dir(&root)?;
    std::fs::write(root.join("visible"), b"fixture")?;
    let image = Image {
        path: std::env::current_exe()?.with_file_name("witchup-file-worker.exe"),
        digest: PIN.ok_or("no worker")?,
    };
    let g = Grant::local(&root, &[], true)?;
    let first = scan(&state.dir, &image, &g, |_| {})?;
    if first.files != 1 || first.bytes != 7 {
        return Ok(76);
    }
    let mut second = Command::new(std::env::current_exe()?)
        .arg("--second")
        .spawn()?;
    if !until(|| matches!(w.is_visible(), Ok(true))) || !second.wait()?.success() {
        return Ok(77);
    }
    if app.tray_by_id("witchup").is_none() || page(&state.dir, first.id, "", 0)?.len() != 1 {
        return Ok(78);
    }
    Ok(0)
}
