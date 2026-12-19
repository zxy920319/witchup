use sha2::{Digest, Sha256};
use std::fs;
use witchup_core::{Grant, Image, Result, history, page, recover, scan};
fn image() -> Image {
    let path = std::env::current_exe()
        .unwrap()
        .ancestors()
        .find(|p| p.ends_with("debug") || p.ends_with("release"))
        .unwrap()
        .join("witchup-file-worker.exe");
    let digest = Sha256::digest(fs::read(&path).expect("build witchup-file-worker first")).into();
    Image { path, digest }
}
#[test]
fn av03_av40_snapshot() -> Result<()> {
    let state = tempfile::tempdir()?;
    let dir = state.path();
    let sample = tempfile::tempdir()?;
    let root = sample.path();
    fs::create_dir(root.join(".codex"))?;
    fs::create_dir(root.join("private"))?;
    for protected in [".codex", "private"] {
        fs::write(root.join(protected).join("unique-marker"), b"never")?;
    }
    fs::write(root.join(".env"), b"never")?;
    fs::write(root.join("first"), b"same")?;
    fs::write(root.join("second"), b"same")?;
    fs::create_dir(root.join("空目录"))?;
    let deep = (0..10).fold(root.to_path_buf(), |p, _| p.join("数据".repeat(15)));
    fs::create_dir_all(&deep)?;
    fs::write(deep.join("一.db"), b"base")?;
    for i in 0..55 {
        fs::write(root.join(format!("row-{i}")), i.to_string())?
    }
    let grant = || Grant::local(root, &[root.join("private")], true);
    assert!(Grant::local(&root.join(".codex"), &[], true).is_err());
    recover(dir)?;
    let image = image();
    let first = scan(dir, &image, &grant()?, |_| {})?;
    assert!(first.change.is_none());
    assert_eq!((first.files, first.excluded), (58, 3));
    assert_eq!(page(dir, first.id, "", 0)?.len(), 51);
    assert_eq!(page(dir, first.id, "", 50)?.len(), 8);
    assert!(page(dir, first.id, "unique-marker", 0)?.is_empty());
    assert!(page(dir, first.id, "first", 0)?[0].duplicate);
    assert_eq!(page(dir, first.id, ".db", 0)?[0].category, "protected");
    let g = grant()?;
    fs::write(root.join("new"), b"new")?;
    assert!(
        scan(dir, &image, &g, |p| if p.files == 32 {
            g.revoke()
        })
        .is_err()
    );
    assert_eq!(history(dir)?[0].status, "cancelled");
    assert!(page(dir, first.id, "new", 0)?.is_empty());
    let before = history(dir)?.len();
    assert!(scan(dir, &image, &g, |_| {}).is_err());
    assert_eq!(history(dir)?.len(), before);
    let second = scan(dir, &image, &grant()?, |_| {})?;
    assert_eq!(second.change.as_ref().unwrap().added, 1);
    assert_eq!(second.change.as_ref().unwrap().delta, 3);
    assert_eq!(second.files, 59);
    assert!(page(dir, first.id, "", 0).is_err());
    let bytes = fs::read(dir.join("inventory.db"))?;
    assert!(!bytes.windows(13).any(|s| s == b"unique-marker"));
    fs::remove_file(dir.join("inventory.db"))?;
    recover(dir)?;
    assert_eq!(history(dir)?.len(), 3);
    assert!(page(dir, second.id, "", 0).is_err());
    let rebuilt = scan(dir, &image, &grant()?, |_| {})?;
    assert_eq!(rebuilt.files, 59);
    assert!(rebuilt.change.is_none());
    fs::remove_file(root.join("new"))?;
    fs::write(root.join("first"), b"x")?;
    let next = scan(dir, &image, &grant()?, |_| {})?.change.unwrap();
    assert_eq!(
        (next.added, next.removed, next.resized, next.delta),
        (0, 1, 1, -6)
    );
    assert_eq!(history(dir)?[0].change.as_ref(), Some(&next));
    Ok(())
}
