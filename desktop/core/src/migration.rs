//! Read-only legacy snapshots and a separate, inactive staging database.
//! Never point old writers at the staging database or enable legacy grants.
use crate::Result;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension,
    backup::{Backup, StepResult},
    params,
};
use sha2::{Digest, Sha256};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::{collections::BTreeMap, fs::File, io::Read, os::windows::io::AsRawHandle, path::Path};
use windows_sys::Win32::Storage::FileSystem::*;
type PhysicalId = (u64, [u8; 16]);
struct Frozen {
    origin: [u8; 16],
    db: Connection,
    _pin: File,
    aliases: std::collections::BTreeSet<std::path::PathBuf>,
}

#[derive(Clone, Copy)]
pub enum Kind {
    Timeline,
    Actions,
    Public,
    Internal,
    Activity,
    Settings,
    KnownRuntime,
    Scopes,
}
#[derive(serde::Deserialize, serde::Serialize)]
struct Settings {
    roots: Vec<String>,
    flows: Vec<String>,
}
#[derive(serde::Deserialize, serde::Serialize)]
struct Scope {
    root: String,
    version: u64,
    archived: bool,
}
fn scoped_path(value: &str) -> bool {
    let path = Path::new(value);
    path.is_absolute()
        && value.as_bytes().get(1) == Some(&b':')
        && !path.components().any(|c| {
            matches!(c, std::path::Component::ParentDir)
                || crate::scan::private(&c.as_os_str().to_string_lossy())
        })
}
fn document(path: &Path) -> Result<Vec<u8>> {
    let _parents = crate::scan::local_directory(path.parent().ok_or("missing source directory")?)?;
    let f = crate::scan::open(path, false)?;
    if crate::scan::links(&f)? != 1 || f.metadata()?.len() > 4 * 1024 * 1024 {
        return Err("unsupported legacy document".into());
    }
    let mut bytes = Vec::new();
    f.take(4 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("oversized document".into());
    }
    Ok(bytes)
}

/// Stable logical source supplied by the binding resolver. Physical identity
/// deduplicates aliases within one freeze, not across unrelated installations.
#[derive(Default)]
pub struct Freeze {
    files: BTreeMap<PhysicalId, Frozen>,
}
impl Freeze {
    pub fn snapshot(&mut self, path: &Path, source: [u8; 16]) -> Result<&Connection> {
        if source == [0; 16] || !path.is_absolute() {
            return Err("unbound source".into());
        }
        let _parents =
            crate::scan::local_directory(path.parent().ok_or("missing source directory")?)?;
        let pin = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let meta = pin.metadata()?;
        if !meta.is_file()
            || meta.file_attributes()
                & (FILE_ATTRIBUTE_REPARSE_POINT
                    | FILE_ATTRIBUTE_OFFLINE
                    | FILE_ATTRIBUTE_RECALL_ON_OPEN
                    | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
                != 0
        {
            return Err("unsupported source".into());
        }
        let mut id = FILE_ID_INFO::default();
        if unsafe {
            GetFileInformationByHandleEx(
                pin.as_raw_handle(),
                FileIdInfo,
                std::ptr::from_mut(&mut id).cast(),
                std::mem::size_of_val(&id) as u32,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        let key = (id.VolumeSerialNumber, id.FileId.Identifier);
        if self
            .files
            .iter()
            .any(|(k, s)| *k != key && s.origin == source)
        {
            return Err("ambiguous source".into());
        }
        let entry = match self.files.entry(key) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => {
                let from = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                from.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN")?;
                let mut copy = Connection::open_in_memory()?;
                {
                    let backup = Backup::new(&from, &mut copy)?;
                    loop {
                        match backup.step(128)? {
                            StepResult::Done => break,
                            StepResult::More => continue,
                            _ => return Err("inconsistent freeze".into()),
                        }
                    }
                }
                copy.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")?;
                let ok: String = copy.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
                if ok != "ok" {
                    return Err("invalid snapshot".into());
                }
                e.insert(Frozen {
                    origin: source,
                    db: copy,
                    _pin: pin,
                    aliases: Default::default(),
                })
            }
        };
        if entry.origin != source {
            return Err("conflicting physical alias".into());
        }
        entry.aliases.insert(path.to_owned());
        Ok(&entry.db)
    }
    pub fn physical_count(&self) -> usize {
        self.files.len()
    }
    pub fn alias_count(&self) -> usize {
        self.files.values().map(|f| f.aliases.len()).sum()
    }
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Counts {
    pub source: usize,
    pub imported: usize,
    pub duplicate: usize,
    pub pending: usize,
    pub failed: usize,
}
impl Counts {
    pub fn balanced(&self) -> bool {
        self.source == self.imported + self.duplicate + self.pending + self.failed
    }
}

pub struct Stage(Connection);
#[derive(Debug, PartialEq, Eq)]
pub enum HoldStatus {
    Offline,
    Missing,
    Changed,
    Unsafe,
    Verified,
}

/// Flat hold on an explicitly selected local volume. Never follow a locator
/// outside this directory. A verified digest is not a restoration grant.
pub fn inspect_hold(root: &Path, locator: &str, size: u64, hash: &str) -> Result<HoldStatus> {
    use crate::scan::{links, open, private};
    use HoldStatus::*;
    if !root.is_absolute()
        || locator.is_empty()
        || locator.contains(['/', '\\', ':', '\0'])
        || locator.ends_with(['.', ' '])
        || private(locator)
        || hash.len() != 64
        || !hash.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Ok(Unsafe);
    }
    let base = locator
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "NUL" | "AUX" | "CONIN$" | "CONOUT$"
    ) || base.starts_with("COM")
        || base.starts_with("LPT")
    {
        return Ok(Unsafe);
    }
    let _dir = match open(root, true) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Offline),
        Err(_) => return Ok(Unsafe),
    };
    let mut f = match open(&root.join(locator), false) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Missing),
        Err(_) => return Ok(Unsafe),
    };
    if links(&f)? != 1 {
        return Ok(Unsafe);
    }
    if f.metadata()?.len() != size {
        return Ok(Changed);
    }
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h)?;
    Ok(
        if format!("{:x}", h.finalize()).eq_ignore_ascii_case(hash) {
            Verified
        } else {
            Changed
        },
    )
}
impl Stage {
    /// This is a private archive only. Never interpreted as settings or jobs.
    pub fn create() -> Result<Self> {
        let c = Connection::open_in_memory()?;
        c.execute_batch(
            "CREATE TABLE staged(
        origin BLOB NOT NULL,domain TEXT NOT NULL,old_key TEXT NOT NULL,revision INTEGER NOT NULL,
        digest BLOB NOT NULL,payload BLOB NOT NULL,state TEXT NOT NULL,
        PRIMARY KEY(origin,domain,old_key,revision))",
        )?;
        Ok(Self(c))
    }
    pub fn count(&self) -> Result<usize> {
        Ok(self
            .0
            .query_row("SELECT count(*) FROM staged", [], |r| r.get(0))?)
    }
    pub fn pending(&self) -> Result<usize> {
        Ok(self.0.query_row(
            "SELECT count(*) FROM staged WHERE state='pending'",
            [],
            |r| r.get(0),
        )?)
    }
    /// Opaque archive lookup. Never used to recreate grants or run a command.
    pub fn archived(&self, origin: [u8; 16], domain: &str, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.0.query_row("SELECT payload FROM staged WHERE origin=? AND domain=? AND old_key=? AND revision=1",
            params![origin,domain,key],|r|r.get(0)).optional()?)
    }
    pub fn import(
        &mut self,
        freeze: &mut Freeze,
        path: &Path,
        origin: [u8; 16],
        kind: Kind,
        live: impl Fn() -> bool,
    ) -> Result<Counts> {
        if !live() {
            return Err("cancelled".into());
        }
        if !path.is_absolute() || origin == [0; 16] {
            return Err("unbound source".into());
        }
        let tx = self.0.transaction()?;
        let mut n = Counts::default();
        let mut add = |domain: &str, key: String, payload: Vec<u8>, pending: bool| -> Result<()> {
            if !live() {
                return Err("cancelled".into());
            }
            n.source += 1;
            if key.is_empty() {
                n.failed += 1;
                return Ok(());
            }
            let digest: [u8; 32] = Sha256::digest(&payload).into();
            let status = if pending { "pending" } else { "archived" };
            let old=tx.query_row("SELECT digest,state FROM staged WHERE origin=? AND domain=? AND old_key=? AND revision=1",params![origin,domain,key],|r|Ok((r.get::<_,[u8;32]>(0)?,r.get::<_,String>(1)?))).optional()?;
            if let Some((hash, state)) = old {
                if hash != digest || state != status {
                    n.failed += 1
                } else {
                    n.duplicate += 1
                }
            } else {
                tx.execute(
                    "INSERT INTO staged VALUES(?,?,?,1,?,?,?)",
                    params![origin, domain, key, digest, payload, status],
                )?;
                if pending {
                    n.pending += 1
                } else {
                    n.imported += 1
                }
            }
            Ok(())
        };
        match kind {
            Kind::Settings => {
                let config: Settings = serde_json::from_slice(&document(path)?)?;
                if !config
                    .roots
                    .iter()
                    .chain(&config.flows)
                    .all(|s| scoped_path(s))
                {
                    return Err("unsupported local reference".into());
                }
                add("D01", "paths".into(), serde_json::to_vec(&config)?, false)?;
            }
            Kind::KnownRuntime => {
                for id in serde_json::from_slice::<Vec<String>>(&document(path)?)? {
                    if id.len() > 256 || id.chars().any(char::is_control) {
                        return Err("invalid runtime id".into());
                    }
                    add("D05", id, Vec::new(), false)?;
                }
            }
            Kind::Scopes => {
                for (key, s) in serde_json::from_slice::<BTreeMap<String, Scope>>(&document(path)?)?
                {
                    if s.version == 0 || !scoped_path(&s.root) {
                        return Err("invalid project reference".into());
                    }
                    add("D11", key, serde_json::to_vec(&s)?, true)?;
                }
            }
            Kind::Activity => {
                let c = freeze.snapshot(path, origin)?;
                let mut q=c.prepare("SELECT event,device,project,task,execution,actor,action,state,at,sent FROM events ORDER BY rowid")?;
                let mut rows = q.query([])?;
                while let Some(r) = rows.next()? {
                    let sent: i64 = r.get(9)?;
                    if !matches!(sent, 0 | 1) {
                        return Err("unknown acknowledgement".into());
                    }
                    let data = serde_json::to_vec(&(
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, String>(7)?,
                        r.get::<_, i64>(8)?,
                        sent,
                    ))?;
                    add("D14", r.get(0)?, data, sent == 0)?;
                }
            }
            Kind::Timeline => {
                let c = freeze.snapshot(path, origin)?;
                let mut q = c.prepare("SELECT id,scope,t,payload FROM snapshots ORDER BY id")?;
                let mut rows = q.query([])?;
                while let Some(row) = rows.next()? {
                    let compressed: Vec<u8> = row.get(3)?;
                    let mut raw = Vec::new();
                    let mut decoder = flate2::read::ZlibDecoder::new(&compressed[..]);
                    (&mut decoder)
                        .take(16 * 1024 * 1024 + 1)
                        .read_to_end(&mut raw)?;
                    if raw.len() > 16 * 1024 * 1024 || decoder.total_in() != compressed.len() as u64
                    {
                        return Err("invalid timeline payload".into());
                    }
                    let _: BTreeMap<String, u64> = serde_json::from_slice(&raw)?;
                    let mut data =
                        serde_json::to_vec(&(row.get::<_, String>(1)?, row.get::<_, f64>(2)?))?;
                    data.push(0);
                    data.extend(compressed);
                    add("D02", row.get::<_, i64>(0)?.to_string(), data, false)?;
                }
            }
            Kind::Actions => {
                let c = freeze.snapshot(path, origin)?;
                let mut rules = c.prepare("SELECT path,rule FROM rules")?;
                let mut rows = rules.query([])?;
                while let Some(row) = rows.next()? {
                    add(
                        "D03",
                        row.get(0)?,
                        row.get::<_, String>(1)?.into_bytes(),
                        false,
                    )?
                }
                // Keep physical objects in place pending a separately authorized reconciliation.
                let mut vault = c.prepare(
                    "SELECT id,t,path,location,bytes,allocated,hash,state,kind,source FROM vault",
                )?;
                let mut rows = vault.query([])?;
                while let Some(r) = rows.next()? {
                    let data = serde_json::to_vec(&(
                        r.get::<_, f64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, u64>(4)?,
                        r.get::<_, Option<u64>>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, String>(7)?,
                        r.get::<_, String>(8)?,
                        r.get::<_, String>(9)?,
                    ))?;
                    add("D04", r.get(0)?, data, true)?;
                }
            }
            Kind::Public | Kind::Internal => {
                let c = freeze.snapshot(path, origin)?;
                let mut q =
                    c.prepare("SELECT id,owner,request,digest,phase,operationId FROM executions")?;
                let mut rows = q.query([])?;
                while let Some(r) = rows.next()? {
                    let phase: String = r.get(4)?;
                    let data = serde_json::to_vec(&(
                        if matches!(kind, Kind::Public) {
                            "public"
                        } else {
                            "internal"
                        },
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        &phase,
                        r.get::<_, Option<String>>(5)?,
                    ))?;
                    add("D18", r.get(0)?, data, phase != "closed")?;
                }
            }
        }
        if !live() || !n.balanced() {
            return Err("interrupted or inconsistent".into());
        }
        if n.failed > 0 {
            // Conflict rolls back this entire source batch.
            n.failed += n.imported + n.pending;
            n.imported = 0;
            n.pending = 0;
        } else {
            tx.commit()?
        }
        Ok(n)
    }
}
