//! Compatibility probe for validation/compare.py. Accept generated fixtures only.
use sha2::{Digest, Sha256};
use std::{env, fs, time::Instant};
use witchup_core::{Grant, Image, Result, page, scan};
fn main() -> Result<()> {
    let root = env::current_dir()?;
    if !root
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .starts_with("probe057-")
    {
        return Err("fixture required".into());
    }
    let dir = tempfile::tempdir()?;
    let path = env::current_exe()?
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("witchup-file-worker.exe");
    let digest = Sha256::digest(fs::read(&path)?).into();
    let image = Image { path, digest };
    let t = Instant::now();
    let summary = scan(dir.path(), &image, &Grant::local(&root, &[], true)?, |_| {})?;
    let scan_time = t.elapsed();
    let rows = page(dir.path(), summary.id, "", 0)?;
    let protected = rows.iter().filter(|v| v.category == "protected").count();
    let twins = rows.iter().filter(|v| v.duplicate).count();
    println!(
        "{} {} {} {} {} {} {} {}",
        summary.files,
        summary.bytes,
        summary.allocated.ok_or("unknown allocation")?,
        protected,
        twins,
        summary.errors,
        summary.excluded,
        summary.offline
    );
    eprintln!("scan+startup={scan_time:?}, first page={:?}", t.elapsed());
    Ok(())
}
