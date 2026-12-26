use anyhow::Result;
use rusqlite::Connection;
use serde_json::json;
use tempfile::tempdir;
use truman_box::{Conflict, Files, Workspace, WorkspaceLimits};

#[test]
fn quotas_paths_and_deduplication_are_transactional() -> Result<()> {
    let mut db = Workspace::with_limits(
        ":memory:",
        WorkspaceLimits {
            max_bytes: 6,
            max_files: 2,
            max_snapshots: 2,
        },
    )?;
    for bad in [
        "", "/root", "..", "a/.", "one//two", "a/../b", "a\\b", "a/", "d:foo", "x\n",
    ] {
        assert!(db.write(bad, "x").is_err());
    }
    assert!(db.write(&"💾".repeat(257), "x").is_err());
    assert_eq!(db.write("δ/x", "abc")?, 1);
    assert!(db.write("δ", "x").is_err());
    assert!(db.write("δ/x/y", "x").is_err());
    assert!(db.save("../no").is_err());
    db.save("one")?;
    assert!(db.save("one").is_err());
    db.write("δ/x", "def")?;
    db.save("two")?;
    assert!(db.save("three").is_err());
    let original = db.load()?;
    assert!(db.write("copy", "abcd").is_err());
    assert!(db.write("new", "x").is_err());
    assert_eq!(db.load()?, original);
    db.write("copy", "def")?;
    assert!(db.write("empty", "").is_err());
    db.restore("one")?;
    assert_eq!(db.read("δ/x")?, b"abc");
    assert!(db.read("copy").is_err());
    db.restore("two")?;
    db.discard("one")?;
    db.write("next", "ghi")?;
    db.remove("δ")?;
    assert_eq!(db.snapshots()?, ["two"]);
    assert_eq!(db.list()?.files[0].path, "next");
    assert_eq!(db.read("next")?, b"ghi");
    Ok(())
}

#[test]
fn compare_and_swap_tombstones_and_forks_survive_reopening() -> Result<()> {
    let folder = tempdir()?;
    let path = folder.path().join("story.sqlite");
    let mut a = Workspace::open(&path)?;
    let mut b = Workspace::open(&path)?;
    a.write("a", "original")?;
    a.save("published")?;
    let stale = b.load()?;
    a.write("a", "changed")?;
    let conflict = b.commit(stale.revision, &stale.files).unwrap_err();
    assert!(conflict.is::<Conflict>());
    let mut fork = Workspace::open(":memory:")?;
    a.fork(&mut fork, Some("published"))?;
    assert!(a.fork(&mut fork, None).is_err());
    fork.write("fork", "isolated")?;
    assert!(b.read("fork").is_err());
    assert_eq!(fork.read("a")?, b"original");
    assert_eq!(b.read("a")?, b"changed");
    let tombstone = a.destroy()?;
    assert!(a.write("revive", "x").is_err());
    let mut c = Workspace::open(&path)?;
    assert_eq!(c.load()?.revision, tombstone);
    assert!(c.list()?.files.is_empty() && c.snapshots()?.is_empty());
    assert!(c.commit(stale.revision, &stale.files).is_err());
    c.write("new", "value")?;
    assert!(b.read("new").is_err());
    assert!(b.destroy().is_err());
    assert_eq!(c.read("new")?, b"value");
    Ok(())
}

#[test]
fn content_checks_and_limits_gate_archive_import() -> Result<()> {
    let mut ws = Workspace::open(":memory:")?;
    let data: Vec<u8> = (0..530_000).map(|i| (i % 251) as u8).collect();
    ws.write("日記/binary", &data)?;
    ws.write("empty", "")?;
    let archive = ws.export_snapshot(None)?;
    let serialized = serde_json::to_value(&archive)?;
    assert_eq!(serialized["format"], "truman.workspace/1");
    let mut incoming = Workspace::open(":memory:")?;
    incoming.import_snapshot(&archive, 0)?;
    assert_eq!(incoming.read("日記/binary")?, data);
    assert!(incoming.read("empty")?.is_empty());
    assert!(incoming.import_snapshot(&archive, 0).is_err());
    let first = serialized["files"][0].clone();
    for files in [
        json!([first, first]),
        json!([{"path":"../escape","data":"","sha256":first["sha256"]}]),
        json!([{"path":"ok","data":"QQ","sha256":first["sha256"]}]),
        json!([{"path":"ok","data":"","sha256":"bad"}]),
    ] {
        let snapshot =
            serde_json::from_value(json!({"format":"truman.workspace/1","files":files}))?;
        assert!(incoming.import_snapshot(&snapshot, 1).is_err());
    }
    assert_eq!(incoming.load()?.revision, 1);
    assert_eq!(incoming.read("日記/binary")?, data);
    Ok(())
}

#[test]
fn partial_sql_writes_roll_back_and_corrupt_data_never_reaches_guest() -> Result<()> {
    let folder = tempdir()?;
    let path = folder.path().join("story.db");
    let mut ws = Workspace::open(&path)?;
    ws.write("old", "one")?;
    let admin = Connection::open(&path)?;
    admin.execute_batch("CREATE TRIGGER fault BEFORE INSERT ON truman_chunk WHEN NEW.n=1 BEGIN SELECT RAISE(ABORT,'write failed'); END;")?;
    let files = Files::from([("big".into(), vec![5; 300_000])]);
    assert!(ws.commit(1, &files).is_err());
    assert_eq!(ws.read("old")?, b"one");
    assert_eq!(ws.list()?.revision, 1);
    admin.execute_batch("DROP TRIGGER fault; UPDATE truman_chunk SET data=zeroblob(3);")?;
    assert!(ws.read("old").is_err());
    assert!(ws.load().is_err());
    assert!(ws.export_snapshot(None).is_err());
    Ok(())
}
