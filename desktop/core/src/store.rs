use crate::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::path::Path;

#[derive(Default, Serialize, Clone, Debug)]
pub struct Summary {
    pub id: i64,
    pub status: String,
    pub files: u64,
    pub bytes: u64,
    pub allocated: Option<u64>,
    pub excluded: u64,
    pub links: u64,
    pub offline: u64,
    pub errors: u64,
    pub started: i64,
    pub change: Option<Change>,
}
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub added: u64,
    pub removed: u64,
    pub resized: u64,
    pub delta: i64,
}
fn change_at(r: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Change>> {
    let Some(added) = r.get::<_, Option<u64>>(10)? else {
        return Ok(None);
    };
    Ok(Some(Change {
        added,
        removed: r.get(11)?,
        resized: r.get(12)?,
        delta: r.get(13)?,
    }))
}
pub(crate) fn difference(
    tx: &rusqlite::Transaction<'_>,
    previous: i64,
    now: i64,
) -> Result<Option<Change>> {
    let Some(bytes) = tx
        .query_row(
            "SELECT b.bytes-a.bytes FROM checkpoint a,checkpoint b WHERE a.run=? AND b.run=?",
            params![previous, now],
            |r| r.get(0),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let changed = tx.query_row(
        "SELECT count(*) FROM entries a JOIN entries b USING(path)
 WHERE a.run=?1 AND b.run=?2 AND a.bytes<>b.bytes",
        params![previous, now],
        |r| r.get(0),
    )?;
    let unique = |a, b| {
        tx.query_row(
            "SELECT count(*) FROM entries e WHERE e.run=?1 AND NOT EXISTS
 (SELECT 1 FROM entries o WHERE o.run=?2 AND o.path=e.path)",
            params![a, b],
            |r| r.get(0),
        )
    };
    Ok(Some(Change {
        added: unique(now, previous)?,
        removed: unique(previous, now)?,
        resized: changed,
        delta: bytes,
    }))
}
#[derive(Serialize, Debug)]
pub struct Item {
    pub path: String,
    pub bytes: u64,
    pub allocated: Option<u64>,
    pub category: String,
    pub duplicate: bool,
}
pub(crate) fn control(dir: &Path) -> Result<Connection> {
    let c = Connection::open(dir.join("witchup.db"))?;
    c.busy_timeout(std::time::Duration::from_secs(2))?;
    c.execute_batch("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS scans(id INTEGER PRIMARY KEY AUTOINCREMENT,started INTEGER DEFAULT(unixepoch()),
 status TEXT NOT NULL,pid INTEGER,birth INTEGER,files INTEGER DEFAULT 0,bytes INTEGER DEFAULT 0,allocated INTEGER,
 excluded INTEGER DEFAULT 0,links INTEGER DEFAULT 0,offline INTEGER DEFAULT 0,errors INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS baselines(id INTEGER PRIMARY KEY,scope BLOB NOT NULL,
 added INTEGER,removed INTEGER,resized INTEGER,delta INTEGER);")?;
    Ok(c)
}
pub(crate) fn inventory(dir: &Path) -> Result<Connection> {
    let c = Connection::open(dir.join("inventory.db"))?;
    c.execute_batch("PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS entries(run INTEGER,path TEXT,bytes INTEGER,allocated INTEGER,category TEXT,digest BLOB,PRIMARY KEY(run,path));
 CREATE INDEX IF NOT EXISTS by_size ON entries(run,bytes DESC,path);
 CREATE INDEX IF NOT EXISTS by_digest ON entries(run,digest);
 CREATE TABLE IF NOT EXISTS checkpoint(run INTEGER PRIMARY KEY,files INTEGER,bytes INTEGER);")?;
    Ok(c)
}
pub fn history(dir: &Path) -> Result<Vec<Summary>> {
    let c = control(dir)?;
    let mut stmt=c.prepare("SELECT id,status,files,bytes,allocated,excluded,links,offline,errors,started,added,removed,resized,delta FROM scans LEFT JOIN baselines USING(id) ORDER BY id DESC LIMIT 50")?;
    Ok(stmt
        .query_map([], |r| {
            Ok(Summary {
                id: r.get(0)?,
                status: r.get(1)?,
                files: r.get(2)?,
                bytes: r.get(3)?,
                allocated: r.get(4)?,
                excluded: r.get(5)?,
                links: r.get(6)?,
                offline: r.get(7)?,
                errors: r.get(8)?,
                started: r.get(9)?,
                change: change_at(r)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}
/// Run once, after acquiring the single-instance lock. Never relaunch old work.
pub fn recover(dir: &Path) -> Result<()> {
    crate::coordinator::Ledger::open(dir)?.interrupt_unfinished()?;
    let c = control(dir)?;
    c.execute(
        "UPDATE scans SET status='interrupted' WHERE status IN ('pending','running')",
        [],
    )?;
    let last = c
        .query_row(
            "SELECT max(id) FROM scans WHERE status='complete'",
            [],
            |r| r.get::<_, Option<i64>>(0),
        )?
        .unwrap_or(-1);
    let mut idx = inventory(dir)?;
    let tx = idx.transaction()?;
    tx.execute("DELETE FROM entries WHERE run<>?", [last])?;
    tx.execute("DELETE FROM checkpoint WHERE run<>?", [last])?;
    tx.commit()?;
    Ok(())
}
pub fn page(dir: &Path, id: i64, filter: &str, offset: u32) -> Result<Vec<Item>> {
    if filter.len() > 512 {
        return Err("filter too long".into());
    }
    let c = control(dir)?;
    let idx = inventory(dir)?;
    let valid = c
        .query_row(
            "SELECT id FROM scans WHERE status='complete' ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    if valid != Some(id) {
        return Err("snapshot expired".into());
    }
    let tx = idx.unchecked_transaction()?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM checkpoint WHERE run=?)",
        [id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err("rebuild required".into());
    }
    let mut s=tx.prepare("SELECT e.path,e.bytes,e.allocated,e.category,EXISTS(SELECT 1 FROM entries o WHERE o.run=e.run AND o.digest=e.digest AND o.path<>e.path) FROM entries e WHERE run=?1 AND instr(lower(path),lower(?2))>0 ORDER BY bytes DESC,path LIMIT 51 OFFSET ?3")?;
    Ok(s.query_map(params![id, filter, offset], |r| {
        Ok(Item {
            path: r.get(0)?,
            bytes: r.get(1)?,
            allocated: r.get(2)?,
            category: r.get(3)?,
            duplicate: r.get(4)?,
        })
    })?
    .collect::<rusqlite::Result<_>>()?)
}
