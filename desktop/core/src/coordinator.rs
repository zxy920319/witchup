//! Durable, single-turn state machine. Local trusted callers only.
//! No command strings, raw model output, external session IDs or prompts.
use crate::{Result, store::control};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::path::Path;
use witchup_file_worker::Launch;

/// Opaque IDs resolved by the host. The request digest covers the scoped
/// input, project, operation, grant and baseline, never a caller-supplied hash.
#[derive(Clone, Copy)]
pub struct Intent {
    pub device: [u8; 16],
    pub request: [u8; 16],
    pub execution: [u8; 16],
    pub snapshot: [u8; 16],
    pub workspace: [u8; 32],
    pub digest: [u8; 32],
    pub lease: i64,
    pub expires: i64,
}
#[derive(Debug, PartialEq)]
pub enum Admission {
    New,
    Existing(String),
    Wait,
}
#[derive(Clone, Copy)]
pub enum Event {
    Approved,
    Result,
    Exited,
    Applied,
    Diff,
    Build,
    Unit,
    Integration,
    Acceptance,
    Commit,
    PullRequest,
    Merged,
    Confirmed,
    Cancelled,
    Unknown,
}
impl Event {
    fn step(self) -> (&'static str, &'static str, &'static str) {
        use Event::*;
        match self {
            Approved => ("intent", "approved", "approved"),
            Result => ("started", "result", "result"),
            Exited => ("result", "exit_ok", "proposed"),
            Applied => ("applying", "verified_change", "applied"),
            Diff => ("applied", "diff", "diff"),
            Build => ("diff", "build", "build"),
            Unit => ("build", "unit", "unit"),
            Integration => ("unit", "integration", "tested"),
            Acceptance => ("tested", "acceptance", "accepted"),
            Commit => ("accepted", "commit", "committed"),
            PullRequest => ("committed", "pr", "review"),
            Merged => ("review", "merged", "merged"),
            Confirmed => ("merged", "hub_confirmed", "complete"),
            Cancelled => ("started", "stopped", "cancelled"),
            Unknown => ("started", "uncertain", "unknown"),
        }
    }
}
pub struct Ledger(Connection);
/// Produced by the host from the selected repository and pinned file.
/// Only opaque digests/identities cross this boundary.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Baseline {
    pub workspace: [u8; 32],
    pub branch: [u8; 32],
    pub remote: [u8; 32],
    pub head: [u8; 32],
    pub file: [u8; 32],
    pub contents: [u8; 32],
}
impl Baseline {
    pub fn fingerprint(self) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        for field in [
            self.workspace,
            self.branch,
            self.remote,
            self.head,
            self.file,
            self.contents,
        ] {
            h.update(field)
        }
        h.finalize().into()
    }
}
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub enum Check {
    NotRun,
    Passed,
}
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct Checks {
    pub diff: Check,
    pub build: Check,
    pub unit: Check,
    pub integration: Check,
}
impl Ledger {
    pub fn open(dir: &Path) -> Result<Self> {
        let c = control(dir)?;
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS turns(
        device BLOB NOT NULL,request BLOB NOT NULL,execution BLOB PRIMARY KEY NOT NULL,
        snapshot BLOB NOT NULL,workspace BLOB NOT NULL,digest BLOB NOT NULL,
        lease INTEGER NOT NULL,expires INTEGER NOT NULL,phase TEXT NOT NULL,
        pid INTEGER,birth INTEGER,UNIQUE(device,request));
        CREATE UNIQUE INDEX IF NOT EXISTS one_writer ON turns(workspace)
        WHERE phase NOT IN ('cancelled','complete');
        CREATE TABLE IF NOT EXISTS turn_events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,execution BLOB NOT NULL,
        kind TEXT NOT NULL,proof BLOB,ack INTEGER NOT NULL DEFAULT 0,
        at INTEGER DEFAULT(unixepoch()),UNIQUE(execution,kind));",
        )?;
        Ok(Self(c))
    }
    pub fn admit(
        &mut self,
        k: &Intent,
        dependencies_ready: bool,
        granted: impl Fn() -> bool,
    ) -> Result<Admission> {
        if !granted()
            || k.lease <= 0
            || [k.device, k.request, k.snapshot, k.execution].contains(&[0; 16])
            || k.workspace == [0; 32]
            || k.digest == [0; 32]
        {
            return Err("invalid or revoked".into());
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some((phase,same))=tx.query_row("SELECT phase,execution=?3 AND snapshot=?4 AND workspace=?5 AND digest=?6 AND lease=?7 AND expires=?8 FROM turns WHERE device=?1 AND request=?2",params![k.device,k.request,k.execution,k.snapshot,k.workspace,k.digest,k.lease,k.expires],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?))).optional()?{
            if !same||!granted(){return Err("conflicting request".into())}
            return Ok(Admission::Existing(phase))
        }
        if !dependencies_ready||tx.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE workspace=? AND phase NOT IN ('cancelled','complete'))",[k.workspace],|r|r.get::<_,bool>(0))?{return Ok(Admission::Wait)}
        if tx.execute("INSERT INTO turns(device,request,execution,snapshot,workspace,digest,lease,expires,phase) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,'intent' WHERE ?8>unixepoch()",params![k.device,k.request,k.execution,k.snapshot,k.workspace,k.digest,k.lease,k.expires])?!=1{return Err("expired".into())}
        tx.execute(
            "INSERT INTO turn_events(execution,kind) VALUES(?,'intent')",
            [k.execution],
        )?;
        if !granted() {
            return Err("revoked".into());
        }
        tx.commit()?;
        Ok(Admission::New)
    }
    fn advance(
        &mut self,
        k: &Intent,
        step: (&str, &str, &str),
        proof: [u8; 32],
        child: Option<Launch>,
        live: impl Fn() -> bool,
    ) -> Result<()> {
        if !live() || proof == [0; 32] {
            return Err("unverified".into());
        }
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (before, event, after) = step;
        let (pid, birth) = child.map_or((None, None), |c| (Some(c.pid), Some(c.created)));
        let n=tx.execute("UPDATE turns SET phase=?,pid=coalesce(?,pid),birth=coalesce(?,birth)
        WHERE device=? AND request=? AND execution=? AND snapshot=? AND workspace=? AND digest=? AND lease=? AND expires=? AND expires>unixepoch() AND phase=?",
        params![after,pid,birth,k.device,k.request,k.execution,k.snapshot,k.workspace,k.digest,k.lease,k.expires,before])?;
        if n != 1 {
            return Err("stale or invalid transition".into());
        }
        tx.execute(
            "INSERT INTO turn_events(execution,kind,proof) VALUES(?,?,?)",
            params![k.execution, event, proof],
        )?;
        if !live() {
            return Err("revoked".into());
        }
        tx.commit()?;
        Ok(())
    }
    pub fn record(
        &mut self,
        k: &Intent,
        evt: Event,
        proof: [u8; 32],
        live: impl Fn() -> bool,
    ) -> Result<()> {
        self.advance(k, evt.step(), proof, None, live)
    }
    /// Only record an intent. The caller must retain the verified handle,
    /// recheck the grant and verify the actual effect before recording Applied.
    pub fn prepare_change(
        &mut self,
        k: &Intent,
        approved: Baseline,
        current: Baseline,
        proposal: [u8; 32],
        live: impl Fn() -> bool,
    ) -> Result<()> {
        use sha2::{Digest, Sha256};
        if !live() || approved != current || k.workspace != current.workspace {
            return Err("baseline changed".into());
        }
        let mut h = Sha256::new();
        for field in [
            current.workspace,
            current.branch,
            current.remote,
            current.head,
            current.file,
            current.contents,
            proposal,
        ] {
            if field == [0; 32] {
                return Err("missing baseline".into());
            }
            h.update(field);
        }
        let matches:bool=self.0.query_row("SELECT count(*)=2 FROM turn_events WHERE execution=? AND ((kind='result' AND proof=?) OR (kind='approved' AND proof=?))",params![k.execution,proposal,approved.fingerprint()],|r|r.get(0))?;
        if !matches {
            return Err("proposal mismatch".into());
        }
        self.advance(
            k,
            ("proposed", "apply_intent", "applying"),
            h.finalize().into(),
            None,
            &live,
        )?;
        if !live() {
            return Err("revoked".into());
        }
        Ok(())
    }
    pub fn checks(&self, k: &Intent) -> Result<Checks> {
        let flag = |x: bool| if x { Check::Passed } else { Check::NotRun };
        Ok(self.0.query_row("SELECT max(kind='diff'),max(kind='build'),max(kind='unit'),max(kind='integration') FROM turns JOIN turn_events USING(execution) WHERE device=? AND request=? AND execution=? AND snapshot=? AND lease=? AND workspace=? AND digest=? AND expires=? GROUP BY execution",
          params![k.device,k.request,k.execution,k.snapshot,k.lease,k.workspace,k.digest,k.expires],|r|Ok(Checks{diff:flag(r.get(0)?),build:flag(r.get(1)?),unit:flag(r.get(2)?),integration:flag(r.get(3)?)}))?)
    }
    /// Run while the owned job is suspended. Veto must tear down the job.
    pub fn receipt(
        &mut self,
        k: &Intent,
        child: Launch,
        image: [u8; 32],
        live: impl Fn() -> bool,
    ) -> Result<()> {
        if child.pid == 0 || child.created == 0 {
            return Err("missing process identity".into());
        }
        self.advance(
            k,
            ("approved", "launch", "started"),
            image,
            Some(child),
            &live,
        )?;
        if !live() {
            return Err("revoked".into());
        }
        Ok(())
    }
    /// Never look up or stop an arbitrary PID. Compare with a retained job handle.
    pub fn owns(&self, k: &Intent, child: Launch) -> Result<bool> {
        Ok(self.0.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE device=? AND request=? AND execution=? AND snapshot=? AND workspace=? AND digest=? AND lease=? AND expires=? AND phase IN ('started','result') AND pid=? AND birth=?)",params![k.device,k.request,k.execution,k.snapshot,k.workspace,k.digest,k.lease,k.expires,child.pid,child.created],|r|r.get(0))?)
    }
    pub fn pending(&self, k: &Intent) -> Result<Vec<(i64, String)>> {
        let mut stmt=self.0.prepare("SELECT seq,kind FROM turn_events JOIN turns USING(execution) WHERE device=? AND request=? AND execution=? AND snapshot=? AND lease=? AND workspace=? AND digest=? AND expires=? AND ack=0 ORDER BY seq LIMIT 100")?;
        Ok(stmt
            .query_map(
                params![
                    k.device,
                    k.request,
                    k.execution,
                    k.snapshot,
                    k.lease,
                    k.workspace,
                    k.digest,
                    k.expires
                ],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
            .collect::<rusqlite::Result<_>>()?)
    }
    pub fn acknowledge(&self, k: &Intent, seq: i64) -> Result<()> {
        if self.0.execute("UPDATE turn_events SET ack=1 WHERE seq=? AND execution IN (SELECT execution FROM turns WHERE device=? AND request=? AND execution=? AND snapshot=? AND lease=? AND workspace=? AND digest=? AND expires=?)",params![seq,k.device,k.request,k.execution,k.snapshot,k.lease,k.workspace,k.digest,k.expires])?!=1{return Err("wrong event".into())}
        Ok(())
    }
    /// Called only on startup under the single-instance lock. Keep ownership
    /// reserved until a separate reconciliation accounts for real effects.
    pub(crate) fn interrupt_unfinished(&mut self) -> Result<()> {
        let tx = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO turn_events(execution,kind) SELECT execution,'uncertain' FROM turns WHERE phase IN ('intent','approved','started','result','applying')",[])?;
        tx.execute("UPDATE turns SET phase='unknown' WHERE phase IN ('intent','approved','started','result','applying')",[])?;
        tx.commit()?;
        Ok(())
    }
}
