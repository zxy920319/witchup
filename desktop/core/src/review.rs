//! Post-completion review. No discovery, process attachment or delete primitive.
//! Git facts come from the trusted host, never from IPC or a repository script.
use crate::{
    Result,
    scan::{links, open, private},
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io,
    os::windows::{fs::MetadataExt, io::AsRawHandle},
    path::{Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::*;

#[derive(Clone, PartialEq, Eq)]
pub struct GitFacts {
    pub root: PathBuf,
    pub main: PathBuf,
    pub branch: String,
    pub target: String,
    pub head: String,
    pub target_head: String,
    pub registered: bool,
    pub locked: bool,
    pub merged: bool,
    pub clean_including_ignored: bool,
    pub gitlinks_or_hidden: bool,
    pub idle: Option<bool>,
}
struct Identity(u64, [u8; 16]);
fn identity(f: &File) -> Result<Identity> {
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
    Ok(Identity(id.VolumeSerialNumber, id.FileId.Identifier))
}

fn visit(root: &Path, rel: &Path, out: &mut BTreeMap<PathBuf, [u8; 32]>) -> Result<()> {
    if rel.components().count() > 128 {
        return Err("depth limit".into());
    }
    let path = root.join(rel);
    let pin = open(&path, true)?;
    let id = identity(&pin)?;
    let mut dir = Sha256::new();
    dir.update(id.0.to_le_bytes());
    dir.update(id.1);
    out.insert(rel.to_owned(), dir.finalize().into());
    for e in fs::read_dir(&path)? {
        let e = e?;
        let name = e.file_name();
        let name = name.to_str().ok_or("unsupported name")?;
        let m = e.metadata()?;
        if m.file_attributes()
            & (FILE_ATTRIBUTE_REPARSE_POINT
                | FILE_ATTRIBUTE_OFFLINE
                | FILE_ATTRIBUTE_ENCRYPTED
                | FILE_ATTRIBUTE_SYSTEM
                | FILE_ATTRIBUTE_RECALL_ON_OPEN
                | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
            != 0
        {
            return Err("unsupported entry".into());
        }
        let gitfile = rel.as_os_str().is_empty() && name == ".git" && m.is_file();
        if (!gitfile && private(name))
            || name.eq_ignore_ascii_case(".gitmodules")
            || matches!(
                name.to_lowercase().rsplit('.').next(),
                Some("db" | "sqlite" | "sqlite3" | "vhdx")
            )
        {
            return Err("protected or nested".into());
        }
        let key = rel.join(name);
        if m.is_dir() {
            visit(root, &key, out)?;
            continue;
        }
        let mut file = open(&e.path(), false)?;
        if links(&file)? != 1 {
            return Err("shared file".into());
        }
        let id = identity(&file)?;
        let mut h = Sha256::new();
        h.update(id.0.to_le_bytes());
        h.update(id.1);
        h.update(file.metadata()?.last_write_time().to_le_bytes());
        io::copy(&mut file, &mut h)?;
        out.insert(key, h.finalize().into());
    }
    Ok(())
}
/// A local selection authorizes only this preview and its content checks.
/// The caller separately attests completion. No persisted registration.
pub struct Selection {
    root: PathBuf,
    _pins: Vec<File>,
}
#[derive(PartialEq, Eq)]
pub struct Preview {
    facts: GitFacts,
    files: BTreeMap<PathBuf, [u8; 32]>,
}
impl Selection {
    pub fn finished(path: &Path, confirmed: bool) -> Result<Self> {
        if !confirmed
            || !path.is_absolute()
            || path
                .components()
                .any(|c| private(&c.as_os_str().to_string_lossy()))
        {
            return Err("selection required".into());
        }
        let pins = crate::scan::local_directory(path)?;
        let root = path.canonicalize()?;
        let s = root.to_str().ok_or("unknown path")?;
        if !s.starts_with(r"\\?\")
            || s.as_bytes().get(5) != Some(&b':')
            || root
                .components()
                .any(|c| private(&c.as_os_str().to_string_lossy()))
        {
            return Err("outside local scope".into());
        }
        Ok(Self { root, _pins: pins })
    }
    pub fn preview(&self, facts: GitFacts) -> Result<Preview> {
        let oid = |s: &str| {
            matches!(s.len(), 40 | 64)
                && s.bytes().all(|b| b.is_ascii_hexdigit())
                && s.bytes().any(|b| b != b'0')
        };
        if facts.root != self.root
            || facts.main == self.root
            || !facts.main.is_absolute()
            || facts.branch.is_empty()
            || facts.target.is_empty()
            || facts.target == facts.branch
            || !oid(&facts.head)
            || !oid(&facts.target_head)
            || facts.head.len() != facts.target_head.len()
            || !facts.registered
            || facts.locked
            || !facts.merged
            || !facts.clean_including_ignored
            || facts.gitlinks_or_hidden
            || facts.idle != Some(true)
            || !self.root.join(".git").is_file()
        {
            return Err("retain tree".into());
        }
        let mut files = BTreeMap::new();
        visit(&self.root, Path::new(""), &mut files)?;
        Ok(Preview { facts, files })
    }
    pub fn unchanged(&self, old: &Preview, now: GitFacts) -> bool {
        self.preview(now).is_ok_and(|new| new == *old)
    }
}
