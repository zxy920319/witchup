//! Driven only by validation/migration.py in disposable directories.
use std::{cell::Cell, fs};
use witchup_core::{
    Result,
    migration::{Freeze, Kind, Stage},
};
fn main() -> Result<()> {
    let dir = std::env::current_dir()?;
    if fs::read(dir.join("synthetic-only"))? != b"migration fixture v1" {
        return Err("use the synthetic driver".into());
    }
    let mut freeze = Freeze::default();
    let mut stage = Stage::create()?;
    assert_eq!(stage.count()?, 0);
    for pass in 0..3 {
        for (n, (name, kind, total, pending)) in [
            ("timeline.sqlite", Kind::Timeline, 2, 0),
            ("actions.db", Kind::Actions, 3, 1),
            ("public/executions.sqlite", Kind::Public, 1, 1),
            ("internal/executions.sqlite", Kind::Internal, 1, 1),
            ("activity.sqlite", Kind::Activity, 2, 1),
            ("settings.json", Kind::Settings, 1, 0),
            ("known_runtime.json", Kind::KnownRuntime, 1, 0),
            ("scopes.json", Kind::Scopes, 1, 1),
        ]
        .into_iter()
        .enumerate()
        {
            let src = dir.join(name);
            let origin = [(n + 1) as u8; 16];
            if pass == 0 {
                let before = stage.count()?;
                let count = Cell::new(0);
                assert!(
                    stage
                        .import(&mut freeze, &src, origin, kind, || {
                            count.set(count.get() + 1);
                            count.get() <= 2
                        })
                        .is_err()
                );
                assert_eq!(stage.count()?, before);
            }
            let c = stage.import(&mut freeze, &src, origin, kind, || true)?;
            assert!(c.balanced());
            assert_eq!(c.source, total);
            assert_eq!(c.failed, 0);
            if pass == 0 {
                assert_eq!(
                    (c.imported, c.pending, c.duplicate),
                    (total - pending, pending, 0)
                )
            } else {
                assert_eq!((c.imported, c.pending, c.duplicate), (0, 0, total))
            }
        }
        assert_eq!((stage.count()?, stage.pending()?), (12, 5));
        println!("stage pass {pass}: 12 rows, 5 unresolved, switch disabled");
    }
    freeze.snapshot(&dir.join("alias.sqlite"), [1; 16])?;
    assert_eq!(freeze.alias_count(), 6);
    assert!(
        freeze
            .snapshot(&dir.join("timeline.sqlite"), [9; 16])
            .is_err()
    );
    assert_eq!(freeze.physical_count(), 5);
    let config = stage.archived([6; 16], "D01", "paths")?.unwrap();
    let cfg = serde_json::from_slice::<serde_json::Value>(&config)?;
    assert!(cfg.get("backend").is_none() && cfg.get("online").is_none());
    assert!(
        stage
            .archived([7; 16], "D05", "fixture-runtime")?
            .unwrap()
            .is_empty()
    );
    let project = stage.archived([8; 16], "D11", "fixture")?.unwrap();
    let scoped = serde_json::from_slice::<serde_json::Value>(&project)?;
    assert_eq!(scoped["version"], 2);
    assert_eq!(scoped["archived"], true);
    assert!(dir.join("测试 project").is_dir());
    let activity = freeze.snapshot(&dir.join("activity.sqlite"), [5; 16])?;
    for (state, sent) in [("requested", 1), ("revoked", 0)] {
        let key: String =
            activity.query_row("SELECT event FROM events WHERE state=?", [state], |r| {
                r.get(0)
            })?;
        let e = stage.archived([5; 16], "D14", &key)?.unwrap();
        let fields = serde_json::from_slice::<serde_json::Value>(&e)?;
        assert_eq!(fields[6], state);
        assert_eq!(fields[8], sent);
    }
    for (id, expected) in [("1", 21), ("2", 34)] {
        use std::io::Read;
        let payload = stage.archived([1; 16], "D02", id)?.unwrap();
        let sep = payload.iter().position(|v| *v == 0).unwrap();
        let mut raw = Vec::new();
        flate2::read::ZlibDecoder::new(&payload[sep + 1..]).read_to_end(&mut raw)?;
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&raw)?["folder"],
            expected
        );
    }
    assert_eq!(
        stage.archived([2; 16], "D03", "wal-only")?.unwrap(),
        b"exclude"
    );
    assert!(stage.archived([2; 16], "D03", "armed")?.is_none());
    for (origin, variant) in [([3; 16], "public"), ([4; 16], "internal")] {
        let payload = stage.archived(origin, "D18", "same-id")?.unwrap();
        assert!(!payload.windows(15).any(|s| s == b"excluded-marker"));
        let fields = serde_json::from_slice::<serde_json::Value>(&payload)?;
        assert_eq!(fields[0], variant);
        assert_eq!(fields[4], "active");
    }
    let tmp = tempfile::tempdir()?;
    let path = tmp.path().join("conflict.sqlite");
    let db = rusqlite::Connection::open(&path)?;
    db.execute_batch(
        "CREATE TABLE rules(path TEXT PRIMARY KEY,rule TEXT);
    CREATE TABLE vault(id,t,path,location,bytes,allocated,hash,state,kind,source);
    INSERT INTO rules VALUES('new','exclude'),('wal-only','allow')",
    )?;
    drop(db);
    let conflict = stage.import(
        &mut Freeze::default(),
        &path,
        [2; 16],
        Kind::Actions,
        || true,
    )?;
    assert_eq!(
        (conflict.source, conflict.failed, stage.count()?),
        (2, 2, 12)
    );
    assert!(stage.archived([2; 16], "D03", "new")?.is_none());
    assert_eq!(
        stage.archived([2; 16], "D03", "wal-only")?.unwrap(),
        b"exclude"
    );
    use witchup_core::migration::{HoldStatus::*, inspect_hold};
    let source = stage.archived([2; 16], "D04", "a")?.unwrap();
    let fields = serde_json::from_slice::<serde_json::Value>(&source)?;
    assert_eq!(fields[1], "restore");
    assert_eq!(fields[2], "item");
    let size = fields[3].as_u64().unwrap();
    assert!(fields[4].is_null());
    let digest = fields[5].as_str().unwrap();
    let hold = dir.join(".witchup-vault-hold");
    assert_eq!(inspect_hold(&hold, "item", size, digest)?, Verified);
    assert_eq!(inspect_hold(&hold, "../item", size, digest)?, Unsafe);
    assert_eq!(inspect_hold(&hold, "absent", size, digest)?, Missing);
    assert_eq!(
        inspect_hold(&tmp.path().join("offline"), "item", size, digest)?,
        Offline
    );
    // Rehearse restoration only in a second, disposable copy. No overwrite.
    let original = tmp.path().join("restore");
    let item = tmp.path().join("item");
    fs::copy(hold.join("item"), &item)?;
    fs::write(&original, b"existing")?;
    let restore = || -> Result<()> {
        if inspect_hold(tmp.path(), "item", size, digest)? != Verified {
            return Err("retain".into());
        }
        let mut dest = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&original)?;
        std::io::copy(&mut fs::File::open(&item)?, &mut dest)?;
        dest.sync_all()?;
        drop(dest);
        assert_eq!(inspect_hold(tmp.path(), "restore", size, digest)?, Verified);
        Ok(())
    };
    assert!(restore().is_err());
    assert_eq!(fs::read(&original)?, b"existing");
    fs::rename(&original, tmp.path().join("collision-preserved"))?;
    restore()?;
    fs::write(&item, b"changed")?;
    assert_eq!(inspect_hold(tmp.path(), "item", size, digest)?, Changed);
    assert_eq!(fs::read(hold.join("item"))?, b"fixture");
    drop(stage);
    assert_eq!(Stage::create()?.count()?, 0);
    println!(
        "PASS 5 physical snapshots, 3 JSON documents, cancelled batches rolled back, original hold in place"
    );
    Ok(())
}
