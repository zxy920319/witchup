use sha2::{Digest, Sha256};
use std::fs;
use witchup_core::{Grant, Image, Result, history, page, recover, scan};

#[test]
fn external_sessions_are_outside_scan_and_recovery() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = tempfile::tempdir()?;
    let root = data.path();
    for denied in [
        r"\\invalid.invalid\share",
        r"\\?\UNC\invalid.invalid\share",
        r"\\.\PhysicalDrive0",
    ] {
        let path = std::path::Path::new(denied);
        assert!(Grant::local(path, &[], false).is_err());
        assert!(Grant::local(root, &[path.to_owned()], false).is_err());
    }
    let state = dir.path();
    let path = std::env::current_exe()?
        .ancestors()
        .find(|p| p.ends_with("debug") || p.ends_with("release"))
        .unwrap()
        .join("witchup-file-worker.exe");
    let image = Image {
        digest: Sha256::digest(fs::read(&path)?).into(),
        path,
    };
    let marker = "external-marker-76934";
    for home in [".CoDeX", ".dsh", "custom"] {
        let session = root.join(home).join("sessions");
        fs::create_dir_all(&session)?;
        fs::write(session.join(format!("{marker}.jsonl")), marker)?;
        fs::write(root.join(home).join(format!("{marker}.txt")), marker)?;
        assert!(Grant::local(&session, &[], true).is_err());
    }
    fs::write(root.join("history.jsonl"), marker)?;
    fs::write(root.join("visible"), "data")?;
    let grant = |hash| Grant::local(root, &[root.join("custom")], hash);
    assert!(Grant::local(&root.join("custom"), &[root.join("custom")], true).is_err());
    recover(state)?;
    for hash in [false, true] {
        let scoped = grant(hash)?;
        assert!(fs::rename(root.join("custom"), root.join("renamed")).is_err());
        let result = scan(state, &image, &scoped, |_| {})?;
        assert_eq!((result.files, result.excluded, result.bytes), (1, 4, 4));
        assert_eq!(page(state, result.id, "", 0)?[0].path, "visible");
        assert!(page(state, result.id, marker, 0)?.is_empty());
        recover(state)?;
    }
    let g = grant(true)?;
    let held = rusqlite::Connection::open(state.join("inventory.db"))?;
    held.execute_batch("BEGIN IMMEDIATE")?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::scope(|s| -> Result<()> {
        let run = s.spawn(|| {
            scan(state, &image, &g, |p| {
                if p.files == 0 {
                    let _ = tx.send(());
                }
            })
        });
        rx.recv_timeout(std::time::Duration::from_secs(8))?;
        let start = std::time::Instant::now();
        g.revoke();
        let elapsed = start.elapsed();
        assert!(!g.active());
        // Control writes must succeed before the inventory writer is released.
        let control = rusqlite::Connection::open(state.join("witchup.db"))?;
        control.execute_batch("BEGIN IMMEDIATE; ROLLBACK")?;
        held.execute_batch("ROLLBACK")?;
        assert!(run.join().unwrap().is_err());
        println!("revoke with inventory writer held {elapsed:?}");
        Ok(())
    })?;
    drop(held);
    recover(state)?;
    assert_eq!(history(state)?[0].status, "cancelled");
    for e in fs::read_dir(state)? {
        let data = fs::read(e?.path())?;
        for forbidden in [marker.as_bytes(), Sha256::digest(marker).as_slice()] {
            assert!(!data.windows(forbidden.len()).any(|x| x == forbidden));
        }
    }
    for home in [".CoDeX", ".dsh", "custom"] {
        assert_eq!(
            fs::read_to_string(
                root.join(home)
                    .join("sessions")
                    .join(format!("{marker}.jsonl"))
            )?,
            marker
        );
    }
    Ok(())
}
