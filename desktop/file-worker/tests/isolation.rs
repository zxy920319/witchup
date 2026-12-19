#![cfg(windows)]
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, BufRead, Read, Write},
    os::windows::io::FromRawHandle,
    path::Path,
};
use witchup_file_worker::{Request, Worker};
const EXE: &str = env!("CARGO_BIN_EXE_witchup-file-worker");
fn access_probe() -> io::Result<()> {
    let mut lines = io::stdin().lock().lines();
    for _ in 0..3 {
        let path = lines.next().unwrap()?;
        for write in [false, true] {
            let error = File::options()
                .read(!write)
                .write(write)
                .open(&path)
                .unwrap_err();
            assert_eq!(error.raw_os_error(), Some(5));
        }
    }
    let handle: usize = lines.next().unwrap()?.parse().unwrap();
    let mut file = unsafe { File::from_raw_handle(handle as *mut _) };
    let mut s = String::new();
    file.read_to_string(&mut s)?;
    assert_eq!(s, "private");
    assert_eq!(file.write(b"x").unwrap_err().raw_os_error(), Some(5));
    let handle: usize = lines.next().unwrap()?.parse().unwrap();
    let mut metadata = unsafe { File::from_raw_handle(handle as *mut _) };
    assert_eq!(metadata.metadata()?.len(), 7);
    assert_eq!(metadata.read(&mut [0]).unwrap_err().raw_os_error(), Some(5));
    Ok(())
}
fn main() -> io::Result<()> {
    if std::env::var_os("WITCHUP_ISOLATED").is_some() {
        return access_probe();
    }
    let tmp = tempfile::tempdir()?;
    let sample = tmp.path().join("sample");
    fs::write(&sample, b"private")?;
    let _db = rusqlite::Connection::open(tmp.path().join("inventory.db")).unwrap();
    let _control = rusqlite::Connection::open(tmp.path().join("witchup.db")).unwrap();
    let exe = std::env::current_exe()?;
    let hash = Sha256::digest(fs::read(&exe)?).into();
    let mut worker = Worker::spawn(&exe, hash, |l| {
        assert!(l.created > 0);
        Ok(())
    })?;
    for name in ["sample", "inventory.db", "witchup.db"] {
        let path = tmp.path().join(name);
        File::options().write(true).open(&path)?;
        writeln!(worker.input, "{}", path.display())?;
    }
    let file = File::options().read(true).write(true).open(&sample)?;
    let remote = worker.share_read(&file, true)?;
    writeln!(worker.input, "{remote}")?;
    let attrs = worker.share_read(&file, false)?;
    writeln!(worker.input, "{attrs}")?;
    assert_eq!(worker.wait(5000)?, 0);
    assert_eq!(fs::read(&sample)?, b"private");
    println!("PASS 6 direct opens denied, delegated read OK, delegated write denied");
    let exe = Path::new(EXE);
    let hash = Sha256::digest(fs::read(exe)?).into();
    assert!(Worker::spawn(exe, [0; 32], |_| panic!()).is_err());
    assert!(Worker::spawn(exe, hash, |_| Err(io::ErrorKind::PermissionDenied.into())).is_err());
    let mut worker = Worker::spawn(exe, hash, |_| Ok(()))?;
    let req = Request {
        job: 1,
        sequence: 1,
        hash: true,
    };
    let result = worker.inspect(req, &File::open(&sample)?, || true)?;
    assert_eq!(result.digest, Some(Sha256::digest(b"private").into()));
    assert_eq!(result.logical, 7);
    worker.finish()?;
    println!("PASS pinned worker, launch veto, metadata and digest");
    let mut worker = Worker::spawn(exe, hash, |_| Ok(()))?;
    worker.input.write_all(&[99; 32])?;
    assert_eq!(worker.wait(5000)?, 2);
    let mut worker = Worker::spawn(exe, hash, |_| Ok(()))?;
    let live = std::cell::Cell::new(true);
    assert!(
        worker
            .inspect(req, &File::open(&sample)?, || live.replace(false))
            .is_err()
    );
    assert_ne!(worker.wait(5000)?, 0);
    println!("PASS incompatible frame and in-flight revocation");
    let mut worker = Worker::spawn(exe, hash, |_| Ok(()))?;
    let mut files = Vec::new();
    for i in 0u8..32 {
        let p = tmp.path().join(i.to_string());
        fs::write(&p, vec![i; i as usize + 1])?;
        files.push(File::open(p)?);
    }
    let items: Vec<_> = files
        .iter()
        .enumerate()
        .map(|(i, f)| {
            (
                Request {
                    job: 12,
                    sequence: i as u64 + 1,
                    hash: i % 2 == 0,
                },
                f,
            )
        })
        .collect();
    let mut invalid = items.clone();
    invalid.push(items[0]);
    assert!(worker.inspect_batch(&invalid, || true).is_err());
    invalid.truncate(2);
    invalid[1].0.job = 13;
    assert!(worker.inspect_batch(&invalid, || true).is_err());
    invalid[1] = invalid[0];
    assert!(worker.inspect_batch(&invalid, || true).is_err());
    let replies = worker.inspect_batch(&items, || true)?;
    assert_eq!(replies.len(), 32);
    for (i, r) in replies.iter().enumerate() {
        assert_eq!(r.logical, i as u64 + 1);
        assert_eq!(
            r.digest,
            (i % 2 == 0).then(|| Sha256::digest(vec![i as u8; i + 1]).into())
        );
    }
    worker.finish()?;
    let mut worker = Worker::spawn(exe, hash, |_| Ok(()))?;
    let checks = std::cell::Cell::new(0);
    assert!(
        worker
            .inspect_batch(&items, || {
                checks.set(checks.get() + 1);
                checks.get() < 35
            })
            .is_err()
    );
    assert_ne!(worker.wait(5000)?, 0);
    println!("PASS bounded mixed batch, mismatched job, duplicate sequence and mid-batch revoke");
    Ok(())
}
