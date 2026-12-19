//! AC-3 rehearsal. Only disposable cache roots are accepted. No live switch entry point.
use crate::{
    Result,
    scan::{links, open, private},
    store::control,
};
use rusqlite::params;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use tempfile::TempDir;
use windows_sys::Win32::{
    Storage::FileSystem::*,
    System::{
        IO::DeviceIoControl, Ioctl::FSCTL_SET_REPARSE_POINT,
        SystemServices::IO_REPARSE_TAG_MOUNT_POINT,
    },
};

fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}
unsafe extern "system" fn progress(
    _: *const COPYFILE2_MESSAGE,
    ctx: *const std::ffi::c_void,
) -> i32 {
    let cancelled = unsafe { &*ctx.cast::<AtomicBool>() };
    if cancelled.load(Ordering::Acquire) {
        COPYFILE2_PROGRESS_CANCEL
    } else {
        COPYFILE2_PROGRESS_CONTINUE
    }
}
fn copy(from: &Path, to: &Path, cancel: &AtomicBool) -> Result<()> {
    let cfg = COPYFILE2_EXTENDED_PARAMETERS {
        dwSize: std::mem::size_of::<COPYFILE2_EXTENDED_PARAMETERS>() as u32,
        dwCopyFlags: COPY_FILE_FAIL_IF_EXISTS | COPY_FILE_NO_OFFLOAD,
        pProgressRoutine: Some(progress),
        pvCallbackContext: std::ptr::from_ref(cancel).cast_mut().cast(),
        ..Default::default()
    };
    let hr = unsafe { CopyFile2(wide(from).as_ptr(), wide(to).as_ptr(), &cfg) };
    if hr < 0 {
        return Err(format!("CopyFile2 failed ({hr:#x})").into());
    }
    Ok(())
}

// The source of a junction must be a new, empty directory. Use a mount-point
// reparse buffer directly; no command interpreter or fallback with more rights.
fn junction(path: &Path, target: &Path) -> Result<()> {
    let canonical = fs::canonicalize(target)?;
    let display = canonical
        .to_str()
        .ok_or("non-unicode")?
        .strip_prefix(r"\\?\")
        .ok_or("expected local target")?;
    if display.as_bytes().get(1) != Some(&b':') {
        return Err("only local fixture".into());
    }
    let nt: Vec<_> = format!(r"\??\{display}").encode_utf16().collect();
    let label: Vec<_> = display.encode_utf16().collect();
    let total = 8 + 2 * (nt.len() + label.len() + 2);
    if total > 16376 {
        return Err("target too long".into());
    }
    let mut buffer = IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes().to_vec();
    for word in [
        total,
        0,
        0,
        nt.len() * 2,
        (nt.len() + 1) * 2,
        label.len() * 2,
    ] {
        buffer.extend_from_slice(&(word as u16).to_le_bytes())
    }
    for word in nt.into_iter().chain([0]).chain(label).chain([0]) {
        buffer.extend_from_slice(&word.to_le_bytes())
    }
    fs::create_dir(path)?;
    let dir = File::options()
        .write(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let mut written = 0;
    if unsafe {
        DeviceIoControl(
            dir.as_raw_handle(),
            FSCTL_SET_REPARSE_POINT,
            buffer.as_ptr().cast(),
            buffer.len() as u32,
            std::ptr::null_mut(),
            0,
            &mut written,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    drop(dir);
    if fs::canonicalize(path)? != canonical {
        return Err("junction verification".into());
    }
    Ok(())
}

#[derive(PartialEq, Debug, Clone)]
struct Proof {
    identity: [u8; 16],
    modified: u64,
    digest: Option<[u8; 32]>,
}
type Manifest = BTreeMap<PathBuf, Proof>;
fn tree(root: &Path) -> Result<Manifest> {
    fn visit(root: &Path, rel: &Path, out: &mut Manifest) -> Result<()> {
        let dir = root.join(rel);
        let _pin = open(&dir, true)?;
        for e in fs::read_dir(&dir)? {
            let e = e?;
            let name = e.file_name();
            let s = name.to_str().ok_or("unrepresentable")?;
            let p = rel.join(&name);
            if private(s)
                || matches!(
                    s.to_ascii_lowercase().as_str(),
                    "inputs" | "outputs" | "documents" | "windows" | "snapshots" | "blobs"
                )
                || matches!(
                    p.extension()
                        .and_then(|v| v.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .as_str(),
                    "sqlite" | "db" | "sys" | "vhdx"
                )
            {
                return Err("protected path".into());
            }
            let m = e.metadata()?;
            if m.file_attributes()
                & (FILE_ATTRIBUTE_REPARSE_POINT
                    | FILE_ATTRIBUTE_OFFLINE
                    | FILE_ATTRIBUTE_ENCRYPTED
                    | FILE_ATTRIBUTE_SYSTEM)
                != 0
            {
                return Err("unsupported attribute".into());
            }
            let mut f = open(&e.path(), m.is_dir())?;
            let mut info = FILE_ID_INFO::default();
            if unsafe {
                GetFileInformationByHandleEx(
                    f.as_raw_handle(),
                    FileIdInfo,
                    std::ptr::from_mut(&mut info).cast(),
                    std::mem::size_of_val(&info) as u32,
                )
            } == 0
            {
                return Err(io::Error::last_os_error().into());
            }
            let digest = if m.is_dir() {
                visit(root, &p, out)?;
                None
            } else {
                if links(&f)? != 1 {
                    return Err("shared file".into());
                }
                let mut sha = Sha256::new();
                io::copy(&mut f, &mut sha)?;
                Some(sha.finalize().into())
            };
            // Parent enumeration can lag the pinned object's timestamps on NTFS.
            out.insert(
                p,
                Proof {
                    identity: info.FileId.Identifier,
                    modified: f.metadata()?.last_write_time(),
                    digest,
                },
            );
        }
        Ok(())
    }
    let mut out = Manifest::new();
    visit(root, Path::new(""), &mut out)?;
    Ok(out)
}
fn same_data(left: &Manifest, right: &Manifest) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .all(|(p, a)| right.get(p).is_some_and(|b| a.digest == b.digest))
}
struct Plan {
    a: TempDir,
    b: TempDir,
    original: Manifest,
}
impl Plan {
    fn new() -> Result<Self> {
        let a = tempfile::tempdir()?;
        let b = tempfile::tempdir_in(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../target")
                .canonicalize()?,
        )?;
        let volume = |path: &Path| -> Result<u64> {
            let f = open(path, true)?;
            let mut id = FILE_ID_INFO::default();
            if unsafe {
                GetFileInformationByHandleEx(
                    f.as_raw_handle(),
                    FileIdInfo,
                    std::ptr::from_mut(&mut id).cast(),
                    std::mem::size_of_val(&id) as u32,
                )
            } == 0
            {
                return Err(io::Error::last_os_error().into());
            }
            Ok(id.VolumeSerialNumber)
        };
        if volume(a.path())? == volume(b.path())? {
            return Err("requires separate test volumes".into());
        }
        let cache = a.path().join("cache");
        fs::create_dir_all(cache.join("nested"))?;
        fs::create_dir(cache.join("empty"))?;
        fs::write(cache.join("nested").join("片段"), vec![17; 1024 * 1024])?;
        fs::write(cache.join("second"), b"second")?;
        let original = tree(&cache)?;
        Ok(Self { a, b, original })
    }
    fn source(&self) -> PathBuf {
        self.a.path().join("cache")
    }
    fn dest(&self) -> PathBuf {
        self.b.path().join("copy")
    }
    fn backup(&self) -> PathBuf {
        self.a.path().join("backup")
    }
    fn verify_roots(&self) -> Result<()> {
        for (root, p) in [(&self.a, self.source()), (&self.b, self.dest())] {
            if p.canonicalize()?.parent() != Some(root.path().canonicalize()?.as_path()) {
                return Err("outside test volume".into());
            }
        }
        if fs::symlink_metadata(self.backup()).is_ok() {
            return Err("backup collision".into());
        }
        Ok(())
    }
    fn run(
        &self,
        cancel: &AtomicBool,
        mut after: impl FnMut(usize),
        interrupt: bool,
    ) -> Result<()> {
        let db = control(self.a.path())?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS operations(id INTEGER PRIMARY KEY,phase TEXT,source TEXT,target TEXT,recovery TEXT,version INTEGER);
        CREATE TABLE IF NOT EXISTS copied(path TEXT PRIMARY KEY,digest BLOB);
        CREATE TABLE IF NOT EXISTS preimage(path TEXT PRIMARY KEY,identity BLOB,modified INTEGER,digest BLOB)")?;
        let (src, dst, bak) = (self.source(), self.dest(), self.backup());
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO operations VALUES(1,'intent',?,?,?,1)",
            params![src.to_str(), dst.to_str(), bak.to_str()],
        )?;
        for (path, p) in &self.original {
            tx.execute(
                "INSERT INTO preimage VALUES(?,?,?,?)",
                params![
                    path.to_str().ok_or("unsupported")?,
                    p.identity.as_slice(),
                    p.modified,
                    p.digest.as_ref().map(|d| d.as_slice())
                ],
            )?;
        }
        tx.commit()?;
        if tree(&src)? != self.original {
            return Err("preview expired".into());
        }
        fs::create_dir(&dst)?;
        self.verify_roots()?;
        let mut count = 0;
        for (name, proof) in &self.original {
            if cancel.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            let (from, to) = (src.join(name), dst.join(name));
            if proof.digest.is_none() {
                fs::create_dir(to)?;
                continue;
            }
            let _pin = open(&from, false)?;
            copy(&from, &to, cancel)?;
            db.execute(
                "INSERT INTO copied VALUES(?,?)",
                params![name.to_str(), proof.digest.unwrap().as_slice()],
            )?;
            count += 1;
            after(count);
        }
        if cancel.load(Ordering::Acquire)
            || !same_data(&self.original, &tree(&dst)?)
            || tree(&src)? != self.original
        {
            return Err("no switch".into());
        }
        self.verify_roots()?;
        db.execute("UPDATE operations SET phase='prepared'", [])?;
        fs::rename(&src, &bak)?;
        if interrupt {
            return Err("interrupted before receipt".into());
        }
        if tree(&bak)? != self.original || cancel.load(Ordering::Acquire) {
            return Err("preserve backup".into());
        }
        junction(&src, &dst)?;
        db.execute("UPDATE operations SET phase='linked'", [])?;
        Ok(())
    }
    fn reopen(a: TempDir, b: TempDir) -> Result<Self> {
        let db = control(a.path())?;
        let mut stmt = db.prepare("SELECT path,identity,modified,digest FROM preimage")?;
        let mut original = Manifest::new();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            original.insert(
                PathBuf::from(row.get::<_, String>(0)?),
                Proof {
                    identity: row.get(1)?,
                    modified: row.get(2)?,
                    digest: row.get(3)?,
                },
            );
        }
        let plan = Self { a, b, original };
        let verified:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE id=1 AND version=1 AND phase IN ('prepared','linked') AND source=? AND target=? AND recovery=?
         AND NOT EXISTS(SELECT path,digest FROM preimage WHERE digest IS NOT NULL EXCEPT SELECT path,digest FROM copied)
         AND NOT EXISTS(SELECT path,digest FROM copied EXCEPT SELECT path,digest FROM preimage WHERE digest IS NOT NULL))",params![plan.source().to_str(),plan.dest().to_str(),plan.backup().to_str()],|r|r.get(0))?;
        if !verified || plan.original.is_empty() {
            return Err("reconcile manually".into());
        }
        Ok(plan)
    }
    fn restore(&self) -> Result<()> {
        let (src, dst, bak) = (self.source(), self.dest(), self.backup());
        if dst.canonicalize()?.parent() != Some(self.b.path().canonicalize()?.as_path())
            || bak.canonicalize()?.parent() != Some(self.a.path().canonicalize()?.as_path())
            || tree(&bak)? != self.original
            || !same_data(&self.original, &tree(&dst)?)
        {
            return Err("unknown side effects".into());
        }
        if let Ok(m) = fs::symlink_metadata(&src) {
            if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
                || src.canonicalize()? != dst.canonicalize()?
            {
                return Err("conflict".into());
            }
            fs::remove_dir(&src)?; // Only the verified fixture junction, never its target.
        }
        fs::rename(&bak, &src)?;
        assert_eq!(tree(&src)?, self.original);
        control(self.a.path())?.execute("UPDATE operations SET phase='restored'", [])?;
        Ok(())
    }
}

#[test]
fn copy_switch_and_restore() -> Result<()> {
    for interrupt in [false, true] {
        let plan = Plan::new()?;
        let start = std::time::Instant::now();
        let done = plan.run(&AtomicBool::new(false), |_| {}, interrupt);
        if interrupt {
            assert_eq!(done.unwrap_err().to_string(), "interrupted before receipt");
            assert!(!plan.source().exists())
        } else {
            done?;
            assert_eq!(plan.source().canonicalize()?, plan.dest().canonicalize()?);
        }
        println!("CopyFile2, hashes, switch checkpoint {:?}", start.elapsed());
        assert!(plan.run(&AtomicBool::new(false), |_| {}, false).is_err());
        let plan = Plan::reopen(plan.a, plan.b)?;
        plan.restore()?;
        assert!(plan.dest().exists());
    }
    Ok(())
}
#[test]
fn mismatched_receipt_never_replays() -> Result<()> {
    let plan = Plan::new()?;
    assert!(plan.run(&AtomicBool::new(false), |_| {}, true).is_err());
    assert!(plan.backup().exists());
    control(plan.a.path())?.execute("UPDATE copied SET digest=zeroblob(32)", [])?;
    assert!(Plan::reopen(plan.a, plan.b).is_err());
    Ok(())
}

#[test]
fn changes_and_occupancy_keep_original() -> Result<()> {
    for cause in [
        "cancel",
        "changed",
        "collision",
        "occupied",
        "secret",
        "link",
        "tamper",
    ] {
        let plan = Plan::new()?;
        let src = plan.source();
        let dst = plan.dest();
        let cancel = AtomicBool::new(false);
        let mut lock = None;
        match cause {
            "collision" => fs::create_dir(&dst)?,
            "occupied" => {
                lock = Some(
                    File::options()
                        .read(true)
                        .share_mode(0)
                        .open(src.join("second"))?,
                )
            }
            "secret" => fs::write(src.join(".env"), "synthetic")?,
            "link" => fs::hard_link(src.join("second"), src.join("extra"))?,
            _ => (),
        }
        let result = plan.run(
            &cancel,
            |n| {
                if n == 1 {
                    match cause {
                        "cancel" => cancel.store(true, Ordering::Release),
                        "changed" => fs::write(src.join("late"), b"new").unwrap(),
                        "tamper" => fs::write(dst.join("nested").join("片段"), b"changed").unwrap(),
                        _ => (),
                    }
                }
            },
            false,
        );
        drop(lock);
        let message = result.unwrap_err().to_string();
        println!("{cause}: {message}");
        if matches!(cause, "cancel" | "changed" | "tamper") {
            assert!(
                matches!(message.as_str(), "cancelled" | "no switch"),
                "{cause}"
            );
        }
        assert!(!plan.backup().exists());
        assert_eq!(fs::read(src.join("second"))?, b"second");
    }
    Ok(())
}
