"""Generate two independent legacy samples, with no installed data paths."""
from contextlib import closing
from pathlib import Path
import hashlib
import sqlite3
import subprocess
import sys
import tempfile
import types

VAULT = "96d49c787e21f0d4d57f4f21fabd0e477ac00d46"
PUBLIC = "5dd2377dbc502d1f303ed6bd38ceb14138e55835"
INTERNAL = "1e2190377fc2a3da5ac5327706e090af59cdfe3b"


def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args])


def assistant(repo, rev, dest):
    dest.mkdir()
    for path in git(repo, "ls-tree", "--name-only", rev).decode().splitlines():
        if path.endswith(".ts") or path in ("package.json", "win32-x64.json"):
            (dest / path).write_bytes(git(repo, "show", rev + ":" + path))
    # Exercise the actual ledger with a local callback. Keep IDs identical
    # across versions to detect accidental overwrites in the new archive.
    subprocess.run(["node", "--input-type=module", "-e", """
        import { Ledger } from './ledger.ts';
        const l = new Ledger('./executions.sqlite');
        const args=['request','fixture','chat','synthetic'];
        const result=l.launch(...args,()=>({operationId:'op',session:'excluded-marker',runtime:'host'}));
        if(l.launch(...args,()=>{throw Error('replay')}).id!==result.id) throw Error('duplicate');
        l.db.prepare('UPDATE executions SET id=? WHERE id=?').run('same-id',result.id);
        if(l.get('same-id').phase!=='active') throw Error('phase');
        l.close();
    """], cwd=dest, check=True)


def vault(dest):
    from witchup_vault import engine, ops, core, business, sync
    ops.ROOT = dest
    core.DATA = dest
    dest.mkdir(exist_ok=True)
    project = dest / "测试 project"
    project.mkdir()
    req = dict(project="fixture", root=str(project), version=0)
    assert business.dispatch("project_save", req)["project"]["version"] == 1
    assert business.dispatch("project_save", req)["code"] == "conflict"
    req["version"] = 1
    assert business.dispatch("project_archive", req)["project"]["archived"]
    assert project.is_dir()
    core.save("settings.json", dict(roots=[str(project)], flows=[], online=True,
                                    backend="excluded-marker"))
    core.save("known_runtime.json", ["fixture-runtime"])
    assert core.load("known_runtime.json", []) == ["fixture-runtime"]
    log = sync.Audit(dest / "activity.sqlite")
    event = types.SimpleNamespace(device="device", project="fixture", task="task",
                                  id="execution", actor="user", action="scan")
    assert log.reserve(event) and not log.reserve(event)
    device = types.SimpleNamespace(id="device", post=lambda _, b: dict(
        device=b["device"], ack=[x["event"] for x in b["events"]]))
    log.exchange(device, types.SimpleNamespace(project=types.SimpleNamespace(key="fixture"), enabled=False))
    log.record(event, "revoked", "user", 777)
    with log.db() as audit:
        assert audit.execute("SELECT state,sent FROM events ORDER BY rowid").fetchall() == [
            ("requested", 1), ("revoked", 0)]
    for stamp, value in [(1, 21), (2, 34), (2, 34)]:
        points, changes = engine.history("local", stamp, {"folder": value}, dest)
    assert len(points) == 2 and changes == [("folder", 13, True)]
    hold = dest / ".witchup-vault-hold"
    hold.mkdir()
    (hold / "item").write_bytes(b"fixture")
    with closing(ops.db()) as con, con:
        con.execute("INSERT INTO rules VALUES('private','exclude')")
        con.execute("INSERT INTO prefs VALUES('armed','true')")
        con.execute("INSERT INTO vault VALUES(?,?,?,?,?,?,?,?,?,?)",
                    ("a", 1, "restore", "item", 7, None,
                     hashlib.sha256(b"fixture").hexdigest(), "隔离", "test", "local"))
    assert ops.pref("armed") is True


def main():
    vault_repo, public_repo, internal_repo = sys.argv[1:4]
    probe = Path("target/debug/examples/migrate.exe").resolve()
    with tempfile.TemporaryDirectory(prefix="migration-") as base:
        pkg = Path(base) / "witchup_vault"
        pkg.mkdir()
        (pkg / "__init__.py").touch()
        for module in ("CDrive", "DiskCare", "engine", "locking", "ops", "advice",
                       "sync", "business", "core", "catalog"):
            p = module + ".py"
            (pkg / p).write_bytes(git(vault_repo, "show", VAULT + ":witchup_vault/" + p))
        sys.path.insert(0, base)
        sys.modules["psutil"] = types.ModuleType("psutil")
        for name in ("Review", "Studio", "controls", "models"):
            sys.modules["witchup_vault." + name] = types.ModuleType(name)
        for sample in ("first", "second"):
            root = Path(base) / sample
            root.mkdir()
            vault(root)
            (root / "alias.sqlite").hardlink_to(root / "timeline.sqlite")
            assistant(public_repo, PUBLIC, root / "public")
            assistant(internal_repo, INTERNAL, root / "internal")
            # Leave a committed change in the WAL with its writer idle.
            with closing(sqlite3.connect(root / "actions.db")) as db:
                db.execute("PRAGMA journal_mode=WAL")
                db.execute("PRAGMA wal_autocheckpoint=0")
                db.execute("INSERT INTO rules VALUES('wal-only','exclude')")
                db.commit()
                assert (root / "actions.db-wal").stat().st_size > 32
                print(sample, "legacy snapshots=2 delta=13 rules=2 held=1 active=2 events=2 project=v2 archived", flush=True)
                if "--baseline" not in sys.argv:
                    (root / "synthetic-only").write_bytes(b"migration fixture v1")
                    subprocess.run([probe], cwd=root, check=True)
                assert db.execute("SELECT COUNT(*) FROM rules").fetchone() == (2,)


if __name__ == "__main__":
    main()
