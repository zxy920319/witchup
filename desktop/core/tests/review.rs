//! Only generated repositories. No Git invocation on untrusted local repositories.
use std::{
    fs::{self, File},
    os::windows::fs::OpenOptionsExt,
    path::Path,
    process::Command,
};
use witchup_core::{
    Result,
    review::{GitFacts, Selection},
};

fn git(root: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy().starts_with("GIT_") {
            cmd.env_remove(k);
        }
    }
    let out = cmd
        .current_dir(root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "NUL")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args([
            "-c",
            "core.hooksPath=NUL",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim_end().to_owned()
}

fn facts(repo: &Path, p: &Path) -> GitFacts {
    let root = p.canonicalize().unwrap();
    let listed = git(repo, &["worktree", "list", "--porcelain", "-z"]);
    let row = listed.split("\0\0").skip(1).find(|r| {
        r.split('\0')
            .next()
            .unwrap()
            .strip_prefix("worktree ")
            .is_some_and(|s| Path::new(s).canonicalize().ok() == Some(root.clone()))
    });
    let meta = git(p, &["rev-parse", "--absolute-git-dir"]);
    GitFacts {
        root,
        main: repo.canonicalize().unwrap(),
        registered: row.is_some(),
        locked: row.is_none_or(|r| r.contains("\0locked") || r.contains("\0prunable"))
            || Path::new(&meta).join("index.lock").exists(),
        branch: git(p, &["branch", "--show-current"]),
        target: "main".into(),
        head: git(p, &["rev-parse", "HEAD"]),
        target_head: git(repo, &["rev-parse", "refs/heads/main"]),
        merged: git(p, &["rev-list", "refs/heads/main..HEAD"]).is_empty(),
        clean_including_ignored: git(p, &["status", "--porcelain=v1", "-z", "--ignored", "-uall"])
            .is_empty(),
        gitlinks_or_hidden: git(p, &["ls-files", "--stage"])
            .lines()
            .any(|l| l.starts_with("160000 "))
            || git(p, &["ls-files", "-v"])
                .lines()
                .any(|l| !l.starts_with("H ")),
        idle: Some(true), // only the test owns these repositories
    }
}
#[test]
fn post_completion_only() -> Result<()> {
    let d = tempfile::tempdir()?;
    let base = d.path();
    git(base, &["init", "-b", "main", "main"]);
    let repo = base.join("main");
    fs::write(repo.join(".gitignore"), ".env\n")?;
    fs::write(repo.join("payload"), "only test data")?;
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "fixture"]);
    assert!(Selection::finished(&repo, false).is_err());
    assert!(
        Selection::finished(&repo, true)?
            .preview(facts(&repo, &repo))
            .is_err()
    );
    for case in [
        "merged",
        "unmerged",
        "detached",
        "ignored",
        "late",
        "head",
        "lock",
        "busy",
        "submodule",
        "nested",
        "identity",
        "unknown",
        "changed",
        "dirty",
        "hidden",
        "index",
        "private",
    ] {
        let p = base.join(case);
        let path = p.to_str().unwrap();
        if case == "detached" {
            git(&repo, &["worktree", "add", "--detach", path, "main"]);
        } else {
            git(&repo, &["worktree", "add", "-b", case, path, "main"]);
        }
        let scope = Selection::finished(&p, true)?;
        let prior = facts(&repo, &p);
        if case == "detached" {
            assert!(scope.preview(prior).is_err());
            continue;
        }
        let preview = scope.preview(prior.clone())?;
        let payload = p.join("payload");
        let mut lock = None;
        match case {
            "unmerged" | "head" => {
                git(&p, &["commit", "--allow-empty", "-m", "local"]);
            }
            "ignored" => fs::write(p.join(".env"), "synthetic")?,
            "late" => fs::write(p.join("new"), "late")?,
            "lock" => {
                git(&repo, &["worktree", "lock", path]);
            }
            "busy" => lock = Some(File::options().read(true).share_mode(0).open(&payload)?),
            "nested" => {
                git(&p, &["init", "child"]);
            }
            "submodule" => {
                git(
                    &p,
                    &[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        "160000",
                        &prior.head,
                        "module",
                    ],
                );
                git(&p, &["commit", "-m", "gitlink"]);
            }
            "identity" => {
                fs::rename(&payload, p.join("before"))?;
                fs::copy(p.join("before"), &payload)?;
                fs::remove_file(p.join("before"))?;
            }
            "changed" | "dirty" => fs::write(&payload, "changed")?,
            "hidden" => {
                git(&p, &["update-index", "--assume-unchanged", "payload"]);
            }
            "index" => fs::write(
                Path::new(&git(&p, &["rev-parse", "--absolute-git-dir"])).join("index.lock"),
                "",
            )?,
            "private" => fs::write(p.join("private.db"), "untouched")?,
            _ => (),
        }
        // Even stale "clean" Git evidence must not hide these changes.
        let mut now = if matches!(
            case,
            "busy" | "changed" | "private" | "late" | "identity" | "ignored"
        ) {
            prior
        } else {
            facts(&repo, &p)
        };
        if case == "unknown" {
            now.idle = None
        }
        assert_eq!(scope.unchanged(&preview, now), case == "merged", "{case}");
        drop(lock);
        assert!(p.join(".git").exists() && payload.exists());
        if case == "ignored" {
            assert_eq!(fs::read(p.join(".env"))?, b"synthetic")
        }
        if case == "late" {
            assert!(p.join("new").exists())
        }
    }
    Ok(())
}
