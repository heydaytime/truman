//! SQLite data layout shared with the Truman TypeScript workspace.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
use truman_sandbox::{Files, validate_path};

const CHUNK: usize = 256 * 1024;
const MAX_INDEX: usize = 4 * 1024 * 1024;
const MAX_SAFE: u64 = (1 << 53) - 1;
const FORMAT: &str = "truman.workspace/1";
const INIT: &str = "
    CREATE TABLE IF NOT EXISTS truman_workspace(id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS truman_chunk(digest TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY(digest,n)) WITHOUT ROWID;";

/// The byte limit applies independently to the live tree and all unique
/// contents retained by the tree and its snapshots.
#[derive(Clone, Copy, Debug)]
pub struct WorkspaceLimits {
    pub max_bytes: usize,
    pub max_files: usize,
    pub max_snapshots: usize,
}

impl Default for WorkspaceLimits {
    fn default() -> Self {
        Self {
            max_bytes: 16 * 1024 * 1024,
            max_files: 1024,
            max_snapshots: 16,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    pub revision: u64,
    pub files: Files,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Listing {
    pub revision: u64,
    pub files: Vec<FileInfo>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct FileInfo {
    pub path: String,
    pub size: usize,
}

/// Portable file data only. No tool grants or runtime state are serialized.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    format: String,
    files: Vec<SnapshotFile>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SnapshotFile {
    path: String,
    data: String,
    sha256: String,
}

#[derive(Debug)]
pub struct Conflict {
    pub expected: u64,
    pub actual: u64,
}

impl std::fmt::Display for Conflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "workspace changed from revision {} to {}. Reload before applying changes",
            self.expected, self.actual
        )
    }
}
impl std::error::Error for Conflict {}

type Tree = Vec<(String, usize, String)>;
type Additions<'a> = BTreeMap<String, &'a [u8]>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    version: u8,
    revision: u64,
    generation: u64,
    live: Tree,
    saved: Vec<(String, Tree)>,
}

fn digest(content: &[u8]) -> String {
    format!("{:x}", Sha256::digest(content))
}

fn check_name(name: &str) -> Result<()> {
    ensure!(
        name.len() <= 128
            && name
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)),
        "invalid snapshot name"
    );
    Ok(())
}

impl Index {
    fn read(tx: &Transaction<'_>, limits: WorkspaceLimits) -> Result<Self> {
        let raw: Option<String> = tx.query_row(
            "SELECT CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END FROM truman_workspace WHERE id=1",
            [MAX_INDEX as i64], |row| row.get(0),
        ).optional()?;
        let Some(raw) = raw else {
            return Ok(Self {
                version: 1,
                revision: 0,
                generation: 0,
                live: vec![],
                saved: vec![],
            });
        };
        let index: Self = serde_json::from_str(&raw).context("invalid workspace index")?;
        index.validate(limits)?;
        Ok(index)
    }

    fn tree(&self, name: Option<&str>) -> Result<&Tree> {
        let Some(name) = name else {
            return Ok(&self.live);
        };
        check_name(name)?;
        self.saved
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, tree)| tree)
            .context("snapshot does not exist")
    }

    fn validate(&self, limits: WorkspaceLimits) -> Result<()> {
        ensure!(
            self.version == 1 && self.generation <= self.revision && self.revision <= MAX_SAFE,
            "invalid workspace version or revision"
        );
        ensure!(
            self.saved.len() <= limits.max_snapshots,
            "too many snapshots"
        );
        let mut names = BTreeSet::new();
        for (name, _) in &self.saved {
            check_name(name)?;
            ensure!(names.insert(name), "duplicate snapshot name");
        }
        let mut retained = BTreeMap::new();
        let mut unique = 0usize;
        for tree in std::iter::once(&self.live).chain(self.saved.iter().map(|(_, tree)| tree)) {
            ensure!(tree.len() <= limits.max_files, "too many workspace files");
            let paths: BTreeSet<_> = tree.iter().map(|(path, _, _)| path.as_str()).collect();
            ensure!(paths.len() == tree.len(), "duplicate file path");
            let mut total = 0usize;
            for (path, size, id) in tree {
                validate_path(path)?;
                for (n, _) in path.match_indices('/') {
                    ensure!(
                        !paths.contains(&path[..n]),
                        "file conflicts with a directory"
                    );
                }
                ensure!(
                    id.len() == 64 && id.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')),
                    "invalid workspace digest"
                );
                total = total.checked_add(*size).context("size overflow")?;
                ensure!(total <= limits.max_bytes, "workspace exceeds maxBytes");
                if let Some(prev) = retained.insert(id, size) {
                    ensure!(prev == size, "inconsistent file sizes");
                } else {
                    unique = unique.checked_add(*size).context("size overflow")?;
                    ensure!(
                        unique <= limits.max_bytes,
                        "retained snapshots and workspace exceed maxBytes"
                    );
                }
            }
        }
        Ok(())
    }

    fn contents(&self) -> BTreeSet<String> {
        self.live
            .iter()
            .chain(self.saved.iter().flat_map(|(_, tree)| tree))
            .map(|(_, _, id)| id.clone())
            .collect()
    }
}

fn read_blob(tx: &Transaction<'_>, size: usize, id: &str) -> Result<Vec<u8>> {
    let mut stmt =
        tx.prepare_cached("SELECT n,data FROM truman_chunk WHERE digest=? ORDER BY n")?;
    let mut rows = stmt.query([id])?;
    let mut result = Vec::with_capacity(size);
    while let Some(row) = rows.next()? {
        let n: i64 = row.get(0)?;
        let data = row.get_ref(1)?.as_blob()?;
        ensure!(
            n == (result.len() / CHUNK) as i64
                && !data.is_empty()
                && data.len() == CHUNK.min(size - result.len()),
            "invalid workspace chunk"
        );
        result.extend_from_slice(data);
    }
    ensure!(
        result.len() == size && digest(&result) == id,
        "missing or damaged workspace content"
    );
    Ok(result)
}

/// One handle, one application-owned SQLite file. Multiple independent handles
/// can share a database. Destroying it invalidates all outstanding handles.
pub struct Workspace {
    db: Connection,
    limits: WorkspaceLimits,
    generation: u64,
}

impl Workspace {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::with_limits(path, WorkspaceLimits::default())
    }

    pub fn with_limits(path: impl AsRef<Path>, limits: WorkspaceLimits) -> Result<Self> {
        let mut db = Connection::open(path)?;
        db.execute_batch("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(INIT)?;
        let generation = Index::read(&tx, limits)?.generation;
        tx.commit()?;
        Ok(Self {
            db,
            limits,
            generation,
        })
    }

    pub fn limits(&self) -> WorkspaceLimits {
        self.limits
    }

    fn begin(&mut self, behavior: TransactionBehavior) -> Result<(Transaction<'_>, Index)> {
        let tx = self.db.transaction_with_behavior(behavior)?;
        let index = Index::read(&tx, self.limits)?;
        ensure!(
            index.generation == self.generation,
            "workspace handle was destroyed"
        );
        Ok((tx, index))
    }

    fn change(
        &mut self,
        additions: Additions<'_>,
        apply: impl FnOnce(&mut Index) -> Result<()>,
    ) -> Result<u64> {
        let limits = self.limits;
        let (tx, mut index) = self.begin(TransactionBehavior::Immediate)?;
        let previous = index.contents();
        apply(&mut index)?;
        index.revision += 1;
        index.validate(limits)?;
        let raw = serde_json::to_string(&index)?;
        ensure!(raw.len() <= MAX_INDEX, "workspace metadata exceeds 4 MiB");
        let next = index.contents();
        for id in previous.difference(&next) {
            tx.execute("DELETE FROM truman_chunk WHERE digest=?", [id])?;
        }
        for id in next.difference(&previous) {
            let bytes = additions.get(id).context("missing new workspace data")?;
            let mut insert =
                tx.prepare_cached("INSERT INTO truman_chunk(digest,n,data) VALUES(?,?,?)")?;
            for (n, part) in bytes.chunks(CHUNK).enumerate() {
                insert.execute(params![id, n as i64, part])?;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO truman_workspace(id,body) VALUES(1,?)",
            [raw],
        )?;
        tx.commit()?;
        Ok(index.revision)
    }

    fn load_tree(&mut self, name: Option<&str>) -> Result<State> {
        let (tx, index) = self.begin(TransactionBehavior::Deferred)?;
        let mut files = Files::new();
        for (path, size, id) in index.tree(name)? {
            files.insert(path.clone(), read_blob(&tx, *size, id)?);
        }
        tx.commit()?;
        Ok(State {
            revision: index.revision,
            files,
        })
    }

    pub fn load(&mut self) -> Result<State> {
        self.load_tree(None)
    }

    /// Atomically replace all live files. A conflicting writer never causes a retry.
    pub fn commit(&mut self, expected_revision: u64, files: &Files) -> Result<u64> {
        ensure!(
            files.len() <= self.limits.max_files,
            "too many workspace files"
        );
        let mut remaining = self.limits.max_bytes;
        let mut live = vec![];
        let mut additions = Additions::new();
        for (path, data) in files {
            validate_path(path)?;
            remaining = remaining
                .checked_sub(data.len())
                .context("workspace exceeds maxBytes")?;
            let id = digest(data);
            live.push((path.clone(), data.len(), id.clone()));
            additions.insert(id, data);
        }
        self.change(additions, |index| {
            if expected_revision != index.revision {
                return Err(Conflict {
                    expected: expected_revision,
                    actual: index.revision,
                }
                .into());
            }
            index.live = live;
            Ok(())
        })
    }

    pub fn list(&mut self) -> Result<Listing> {
        let (tx, index) = self.begin(TransactionBehavior::Deferred)?;
        tx.commit()?;
        let mut files: Vec<_> = index
            .live
            .into_iter()
            .map(|(path, size, _)| FileInfo { path, size })
            .collect();
        files.sort_by(|a, b| a.path.encode_utf16().cmp(b.path.encode_utf16()));
        Ok(Listing {
            revision: index.revision,
            files,
        })
    }

    pub fn read(&mut self, path: &str) -> Result<Vec<u8>> {
        validate_path(path)?;
        let (tx, index) = self.begin(TransactionBehavior::Deferred)?;
        let (_, size, id) = index
            .live
            .iter()
            .find(|(p, _, _)| p == path)
            .context("file does not exist")?;
        let bytes = read_blob(&tx, *size, id)?;
        tx.commit()?;
        Ok(bytes)
    }

    pub fn write(&mut self, path: &str, bytes: impl AsRef<[u8]>) -> Result<u64> {
        validate_path(path)?;
        let bytes = bytes.as_ref();
        ensure!(
            bytes.len() <= self.limits.max_bytes,
            "file exceeds maxBytes"
        );
        let id = digest(bytes);
        self.change(Additions::from([(id.clone(), bytes)]), |index| {
            index.live.retain(|(p, _, _)| p != path);
            index.live.push((path.into(), bytes.len(), id));
            Ok(())
        })
    }

    pub fn remove(&mut self, path: &str) -> Result<u64> {
        validate_path(path)?;
        let prefix = format!("{path}/");
        self.change(Additions::new(), |index| {
            let old = index.live.len();
            index
                .live
                .retain(|(p, _, _)| p != path && !p.starts_with(&prefix));
            ensure!(old != index.live.len(), "file or folder does not exist");
            Ok(())
        })
    }

    pub fn save(&mut self, name: &str) -> Result<u64> {
        check_name(name)?;
        self.change(Additions::new(), |index| {
            ensure!(
                !index.saved.iter().any(|(key, _)| key == name),
                "snapshot name already exists"
            );
            index.saved.push((name.into(), index.live.clone()));
            Ok(())
        })
    }

    pub fn snapshots(&mut self) -> Result<Vec<String>> {
        let (tx, index) = self.begin(TransactionBehavior::Deferred)?;
        tx.commit()?;
        let mut names: Vec<_> = index.saved.into_iter().map(|(k, _)| k).collect();
        names.sort();
        Ok(names)
    }

    pub fn restore(&mut self, name: &str) -> Result<u64> {
        self.change(Additions::new(), |index| {
            index.live = index.tree(Some(name))?.clone();
            Ok(())
        })
    }

    pub fn discard(&mut self, name: &str) -> Result<u64> {
        check_name(name)?;
        self.change(Additions::new(), |index| {
            let old = index.saved.len();
            index.saved.retain(|(key, _)| key != name);
            ensure!(old != index.saved.len(), "snapshot does not exist");
            Ok(())
        })
    }

    pub fn export_snapshot(&mut self, name: Option<&str>) -> Result<Snapshot> {
        let state = self.load_tree(name)?;
        let files = state
            .files
            .into_iter()
            .map(|(path, bytes)| SnapshotFile {
                path,
                data: STANDARD.encode(&bytes),
                sha256: digest(&bytes),
            })
            .collect();
        Ok(Snapshot {
            format: FORMAT.into(),
            files,
        })
    }

    pub fn import_snapshot(&mut self, snapshot: &Snapshot, expected_revision: u64) -> Result<u64> {
        ensure!(snapshot.format == FORMAT, "unsupported workspace snapshot");
        ensure!(
            snapshot.files.len() <= self.limits.max_files,
            "too many workspace files"
        );
        let mut files = Files::new();
        let mut remaining = self.limits.max_bytes;
        for entry in &snapshot.files {
            validate_path(&entry.path)?;
            ensure!(
                entry.data.len() <= remaining.div_ceil(3).saturating_mul(4),
                "snapshot exceeds maxBytes"
            );
            let bytes = STANDARD
                .decode(&entry.data)
                .context("invalid snapshot base64")?;
            remaining = remaining
                .checked_sub(bytes.len())
                .context("snapshot exceeds maxBytes")?;
            ensure!(
                digest(&bytes) == entry.sha256,
                "snapshot content digest mismatch"
            );
            ensure!(
                files.insert(entry.path.clone(), bytes).is_none(),
                "duplicate file path"
            );
        }
        self.commit(expected_revision, &files)
    }

    pub fn fork(&mut self, destination: &mut Workspace, name: Option<&str>) -> Result<u64> {
        destination.commit(0, &self.load_tree(name)?.files)
    }

    /// Preserve the generation marker to prevent stale handles from writing to
    /// a newly opened workspace at the same path.
    pub fn destroy(&mut self) -> Result<u64> {
        self.change(Additions::new(), |index| {
            index.generation = index.revision + 1;
            index.live.clear();
            index.saved.clear();
            Ok(())
        })
    }
}
