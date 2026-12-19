//! Warm-cache core and owned worker only. No UI, external process or hub.
use sha2::{Digest, Sha256};
use std::{env, fs, time::Instant};
use witchup_core::{Grant, Image, Result, history, page, recover, scan_measured};
fn main() -> Result<()> {
    let root = env::current_dir()?;
    if !root
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .starts_with("probe057-")
    {
        return Err("synthetic folder required".into());
    }
    let state = tempfile::tempdir()?;
    let dir = state.path();
    recover(dir)?;
    let path = env::current_exe()?
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("witchup-file-worker.exe");
    let image = Image {
        digest: Sha256::digest(fs::read(&path)?).into(),
        path,
    };
    for mode in ["meta", "hash", "cancel"] {
        let grant = Grant::local(&root, &[], mode == "hash")?;
        let mut stop = None;
        let mut first = None;
        let mut high = None;
        let start = Instant::now();
        let r = scan_measured(dir, &image, &grant, |p, sample| {
            if p.files == 1 {
                first = Some(start.elapsed())
            }
            if let Some((host, worker)) = sample {
                high = high.max(Some((host + worker, host, worker)))
            }
            if mode == "cancel" && p.files == 32 {
                stop = Some(Instant::now());
                grant.revoke()
            }
        });
        let elapsed = start.elapsed().as_secs_f64();
        if let Some(t) = stop {
            let latency = t.elapsed();
            assert!(r.is_err());
            assert_eq!(history(dir)?[0].status, "cancelled");
            println!("cancel_to_return_ms={:.2}", latency.as_secs_f64() * 1000.);
            continue;
        }
        let s = r?;
        assert_ne!(mode, "cancel");
        assert_eq!((s.files, s.bytes, s.errors), (512, 33554432, 0));
        let p = page(dir, s.id, "", 0)?;
        let ready = start.elapsed();
        assert_eq!(p.len(), 51);
        let (sum, host, worker) = high.ok_or("metrics unavailable")?;
        println!(
            "{mode} n={} first_ms={:.2} scan_ms={:.2} page_ms={:.2} files_s={:.1} sample_ws_mib={:.2}+{:.2}={:.2}",
            s.files,
            first.unwrap().as_secs_f64() * 1000.,
            elapsed * 1000.,
            ready.as_secs_f64() * 1000.,
            s.files as f64 / elapsed,
            host as f64 / 1048576.,
            worker as f64 / 1048576.,
            sum as f64 / 1048576.
        );
    }
    Ok(())
}
