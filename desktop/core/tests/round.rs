//! Real restricted one-shot fixture, no CLI account or external session.
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
    process::Command,
};
use witchup_core::{
    Result,
    coordinator::{
        Admission, Baseline, Check, Checks,
        Event::{self, *},
        Intent, Ledger,
    },
    recover,
};
use witchup_file_worker::{Launch, Worker};

fn intent() -> Intent {
    Intent {
        device: [1; 16],
        request: [2; 16],
        execution: [3; 16],
        snapshot: [4; 16],
        workspace: [5; 32],
        digest: [6; 32],
        lease: 1,
        expires: 4_102_444_800,
    }
}
fn child() -> Result<()> {
    let mut b = [0; 1];
    io::stdin().read_exact(&mut b)?;
    match b[0] {
        1 => io::stdout().write_all(b"proposal")?,
        2 => {
            io::stdin().read_exact(&mut b)?;
            assert_eq!(b, [0])
        }
        _ => return Err("unexpected fixture".into()),
    }
    Ok(())
}
fn proof(e: Event) -> [u8; 32] {
    Sha256::digest([e as u8]).into()
}
fn run(dir: &Path, case: &str) -> Result<()> {
    let k = intent();
    let mut l = Ledger::open(dir)?;
    let allow = || true;
    assert_eq!(l.admit(&k, false, allow)?, Admission::Wait);
    assert!(l.admit(&k, true, || false).is_err());
    assert!(l.admit(&Intent { expires: 1, ..k }, true, allow).is_err());
    assert_eq!(l.admit(&k, true, allow)?, Admission::New);
    assert!(
        l.admit(
            &Intent {
                digest: [7; 32],
                ..k
            },
            true,
            allow
        )
        .is_err()
    );
    let other = Intent {
        request: [7; 16],
        execution: [8; 16],
        ..k
    };
    assert_eq!(l.admit(&other, true, allow)?, Admission::Wait);
    assert_eq!(
        l.admit(
            &Intent {
                workspace: [9; 32],
                request: [10; 16],
                execution: [11; 16],
                ..k
            },
            true,
            allow
        )?,
        Admission::New
    );
    if case == "intent" {
        std::process::exit(31)
    }
    let b = Baseline {
        workspace: k.workspace,
        branch: [2; 32],
        remote: [3; 32],
        head: [4; 32],
        file: [6; 32],
        contents: Sha256::digest([]).into(),
    };
    l.record(&k, Approved, b.fingerprint(), allow)?;
    let path = std::env::current_exe()?;
    let hash = Sha256::digest(fs::read(&path)?).into();
    let proc = Worker::spawn(&path, hash, |launch| {
        if case == "receipt" {
            return Err(io::ErrorKind::Interrupted.into());
        }
        l.receipt(&k, launch, hash, allow).map_err(io::Error::other)
    });
    if case == "receipt" {
        assert!(proc.is_err());
        std::process::exit(32)
    }
    let mut proc = proc?;
    assert!(l.owns(&k, proc.launch)?);
    assert!(!l.owns(
        &k,
        Launch {
            created: proc.launch.created + 1,
            ..proc.launch
        }
    )?);
    assert!(!l.owns(&other, proc.launch)?);
    let stale = Intent { lease: 2, ..k };
    assert!(!l.owns(&stale, proc.launch)?);
    assert!(
        l.record(&stale, Event::Result, proof(Event::Result), allow)
            .is_err()
    );
    if matches!(case, "cancel" | "timeout") {
        proc.input.write_all(&[2])?;
        assert_eq!(proc.wait(20).unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(l.owns(&k, proc.launch)?);
        if case == "cancel" {
            proc.input.write_all(&[0])?;
            assert_eq!(proc.wait(5000)?, 0)
        } else {
            proc.stop()?;
            assert_ne!(proc.wait(0)?, 0)
        }
        l.record(&k, Cancelled, proof(Cancelled), allow)?;
        assert!(!l.owns(&k, proc.launch)?);
        assert!(
            l.record(&k, Event::Result, proof(Event::Result), allow)
                .is_err()
        );
        return Ok(());
    }
    proc.input.write_all(&[1])?;
    assert_eq!(proc.wait(5000)?, 0);
    let mut reply = [0; 8];
    proc.output.read_exact(&mut reply)?;
    assert_eq!(&reply, b"proposal");
    drop(proc);
    l.record(&k, Event::Result, Sha256::digest(reply).into(), allow)?;
    l.record(&k, Exited, proof(Exited), allow)?;
    let proposal = Sha256::digest(reply).into();
    assert!(l.prepare_change(&k, b, b, proposal, || false).is_err());
    assert!(l.prepare_change(&k, b, b, [11; 32], allow).is_err());
    for changed in [
        Baseline {
            workspace: [7; 32],
            ..b
        },
        Baseline {
            branch: [7; 32],
            ..b
        },
        Baseline {
            remote: [7; 32],
            ..b
        },
        Baseline { head: [7; 32], ..b },
        Baseline { file: [7; 32], ..b },
        Baseline {
            contents: [7; 32],
            ..b
        },
    ] {
        assert!(l.prepare_change(&k, b, changed, proposal, allow).is_err());
        assert!(
            l.prepare_change(&k, changed, changed, proposal, allow)
                .is_err()
        );
    }
    assert!(!dir.join("effect").exists());
    l.prepare_change(&k, b, b, proposal, allow)?;
    assert!(l.prepare_change(&k, b, b, proposal, allow).is_err());
    let mut f = fs::File::options()
        .create_new(true)
        .write(true)
        .open(dir.join("effect"))?;
    f.write_all(&reply)?;
    f.sync_all()?;
    drop(f);
    if case == "applied" {
        std::process::exit(33)
    }
    l.record(
        &k,
        Applied,
        Sha256::digest(fs::read(dir.join("effect"))?).into(),
        allow,
    )?;
    if case == "diff" {
        assert_eq!(
            l.checks(&k)?,
            Checks {
                diff: Check::NotRun,
                build: Check::NotRun,
                unit: Check::NotRun,
                integration: Check::NotRun
            }
        );
        for args in [
            vec!["init", "--quiet"],
            vec!["add", "--intent-to-add", "effect"],
            vec!["diff", "--check"],
        ] {
            let mut git = Command::new("git");
            for (name, _) in std::env::vars_os() {
                if name.to_string_lossy().starts_with("GIT_") {
                    git.env_remove(name);
                }
            }
            assert!(
                git.current_dir(dir)
                    .env("GIT_CONFIG_NOSYSTEM", "1")
                    .env("GIT_CONFIG_GLOBAL", "NUL")
                    .args(["-c", "core.hooksPath=NUL"])
                    .args(args)
                    .status()?
                    .success()
            );
        }
    }
    l.record(&k, Diff, proof(Diff), allow)?;
    assert_eq!(
        l.checks(&k)?,
        Checks {
            diff: Check::Passed,
            build: Check::NotRun,
            unit: Check::NotRun,
            integration: Check::NotRun
        }
    );
    assert!(l.record(&k, Confirmed, proof(Confirmed), allow).is_err());
    assert!(l.record(&k, Merged, proof(Merged), allow).is_err());
    assert!(l.record(&k, Build, [0; 32], allow).is_err());
    assert!(
        l.pending(&k)?
            .iter()
            .all(|(_, name)| !matches!(name.as_str(), "unit" | "build" | "integration"))
    );
    if case == "diff" {
        return Ok(());
    }
    // Gate mechanics only. All evidence values below are synthetic.
    for e in [
        Build,
        Unit,
        Integration,
        Acceptance,
        Commit,
        PullRequest,
        Merged,
        Confirmed,
    ] {
        l.record(&k, e, proof(e), allow)?;
    }
    assert_eq!(l.admit(&other, true, allow)?, Admission::New);
    Ok(())
}
fn main() -> Result<()> {
    if std::env::var_os("WITCHUP_ISOLATED").is_some() {
        return child();
    }
    if let Some(case) = std::env::args()
        .nth(1)
        .filter(|s| s.starts_with("fixture-"))
    {
        let dir = std::env::current_dir()?;
        assert!(
            dir.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("round056-")
        );
        return run(&dir, &case[8..]);
    }
    for (case, exit, phase) in [
        ("intent", 31, "unknown"),
        ("receipt", 32, "unknown"),
        ("applied", 33, "unknown"),
        ("cancel", 0, "cancelled"),
        ("timeout", 0, "cancelled"),
        ("diff", 0, "diff"),
        ("gate", 0, "complete"),
    ] {
        let d = tempfile::Builder::new().prefix("round056-").tempdir()?;
        let dir = d.path();
        let status = Command::new(std::env::current_exe()?)
            .arg(format!("fixture-{case}"))
            .current_dir(dir)
            .status()?;
        assert_eq!(status.code(), Some(exit), "{case}");
        recover(dir)?;
        recover(dir)?;
        let k = intent();
        let mut l = Ledger::open(dir)?;
        assert_eq!(
            l.admit(&k, true, || true)?,
            Admission::Existing(phase.into())
        );
        let events = l.pending(&k)?;
        assert_eq!(events, Ledger::open(dir)?.pending(&k)?);
        assert_eq!(
            events.iter().filter(|(_, name)| name == "launch").count(),
            usize::from(!matches!(case, "intent" | "receipt"))
        );
        assert!(
            l.acknowledge(&Intent { lease: 21, ..k }, events[0].0)
                .is_err()
        );
        for (seq, _) in events {
            l.acknowledge(&k, seq)?;
            l.acknowledge(&k, seq)?
        }
        assert!(l.pending(&k)?.is_empty());
        if matches!(case, "applied" | "diff" | "gate") {
            assert_eq!(fs::read(dir.join("effect"))?, b"proposal")
        } else {
            assert!(!dir.join("effect").exists())
        }
        println!("PASS {case} -> {phase}, duplicate suppressed, ACK replay only");
    }
    Ok(())
}
