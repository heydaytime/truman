//! Check a complete release before its artifacts reach an execution engine.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::Write,
    path::Path,
};
use zeroize::Zeroizing;

const KEY: &str = "TRUMAN_RELEASE_PUBLIC_KEY";
const SIGNATURE: &str = "release.sig";

pub fn identifier(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && !matches!(s, "router" | "truman" | "truman_router")
}

pub fn registry(tasks: &BTreeMap<String, String>) -> String {
    let mut registry = String::new();
    let mut entries = Vec::new();
    for (idx, (name, digest)) in tasks.iter().enumerate() {
        registry.push_str(&format!("import task{idx} from './{name}/{name}.wasm';\n"));
        entries.push(format!("['{digest}',task{idx}]"));
    }
    registry.push_str(&format!(
        "export default new Map([{}]);\n",
        entries.join(",")
    ));
    registry
}

// Contents are canonical, so duplicate JSON fields and unexpected metadata are rejected.
struct Package {
    modules: BTreeMap<String, Vec<u8>>,
    message: Vec<u8>,
    signature: Option<Signature>,
}

fn names(dir: &Path) -> Result<BTreeSet<String>> {
    ensure!(
        dir.symlink_metadata()?.is_dir(),
        "expected a package directory"
    );
    fs::read_dir(dir)?
        .map(|entry| {
            let name = entry?.file_name();
            name.into_string()
                .map_err(|_| anyhow::anyhow!("invalid package file name"))
        })
        .collect()
}

fn read(path: &Path) -> Result<Vec<u8>> {
    ensure!(
        path.symlink_metadata()?.is_file(),
        "expected regular file {}",
        path.display()
    );
    Ok(fs::read(path)?)
}

fn package(root: &Path) -> Result<Package> {
    let mut files = names(root)?;
    let signature = if files.remove(SIGNATURE) {
        let bytes = read(&root.join(SIGNATURE))?;
        Some(Signature::from_slice(&bytes).context("malformed release signature")?)
    } else {
        None
    };
    let catalog = read(&root.join("catalog.json"))?;
    let data: serde_json::Value = serde_json::from_slice(&catalog)?;
    let tasks: BTreeMap<String, String> = serde_json::from_value(data["tasks"].clone())?;
    ensure!(!tasks.is_empty(), "empty catalog");
    ensure!(
        catalog == serde_json::to_vec(&json!({"tasks":tasks}))?,
        "noncanonical catalog"
    );
    let mut expected: BTreeSet<_> = tasks.keys().cloned().collect();
    expected.extend(["registry.mjs".into(), "catalog.json".into()]);
    ensure!(files == expected, "unexpected or missing release files");

    let mut modules = BTreeMap::new();
    let mut digests = BTreeSet::new();
    let mut router_digests = BTreeSet::new();
    for (name, digest) in &tasks {
        ensure!(
            identifier(name) && digests.insert(digest),
            "invalid task or duplicate digest"
        );
        let dir = root.join(name);
        let file = format!("{name}.wasm");
        ensure!(
            names(&dir)?
                == BTreeSet::from([file.clone(), "manifest.json".into(), "router.wasm".into()]),
            "unexpected or missing files for {name}"
        );
        let module = read(&dir.join(file))?;
        ensure!(
            format!("{:x}", Sha256::digest(&module)) == *digest,
            "task digest mismatch for {name}"
        );
        let router = read(&dir.join("router.wasm"))?;
        let router_digest = format!("{:x}", Sha256::digest(&router));
        let manifest = json!({"name":name,"digest":digest,"routerDigest":router_digest});
        ensure!(
            read(&dir.join("manifest.json"))? == serde_json::to_vec(&manifest)?,
            "manifest or artifact mismatch for {name}"
        );
        router_digests.insert(router_digest);
        modules.insert(name.clone(), module);
    }
    ensure!(
        router_digests.len() == 1,
        "tasks use different router builds"
    );
    ensure!(
        read(&root.join("registry.mjs"))? == registry(&tasks).as_bytes(),
        "worker registry mismatch"
    );

    // The catalog fixes task names and module hashes. Together with the single router
    // hash it determines every byte of the canonical manifests and Worker registry.
    let mut message = b"truman-release-v1\0".to_vec();
    message.extend_from_slice(&Sha256::digest(catalog));
    message.extend_from_slice(router_digests.first().unwrap().as_bytes());
    Ok(Package {
        modules,
        message,
        signature,
    })
}

/// Structural checks for the temporary, unsigned output of a local build.
pub fn check_build(root: &Path) -> Result<()> {
    ensure!(
        package(root)?.signature.is_none(),
        "unexpected signature in staging area"
    );
    Ok(())
}

fn trusted_key() -> Result<Option<VerifyingKey>> {
    let Some(raw) = env::var_os(KEY) else {
        return Ok(None);
    };
    let key = raw.to_str().context("invalid TRUMAN_RELEASE_PUBLIC_KEY")?;
    let bytes: [u8; 32] = STANDARD
        .decode(key)?
        .try_into()
        .ok()
        .context("expected a Base64 Ed25519 release public key")?;
    Ok(Some(VerifyingKey::from_bytes(&bytes)?))
}

/// With a pinned key, every invocation requires a matching signature. A signed package
/// also requires a pin, so a deployment never silently skips signature verification.
pub fn verify(root: &Path, signed: bool) -> Result<BTreeMap<String, Vec<u8>>> {
    let key = trusted_key()?;
    let release = package(root)?;
    match key {
        Some(key) => {
            let signature = release.signature.context("missing release signature")?;
            key.verify_strict(&release.message, &signature)
                .context("invalid release signature")?;
        }
        None => ensure!(
            !signed && release.signature.is_none(),
            "set {KEY} to a trusted Ed25519 public key"
        ),
    }
    // Keep the exact checked bytes for host execution. Never reopen the modules.
    Ok(release.modules)
}

/// Sign reviewed build output with a dedicated Base64 Ed25519 seed. Returns the public key.
pub fn sign(root: &Path, encoded: &str) -> Result<String> {
    let mut seed = Zeroizing::new([0u8; 32]);
    let len = STANDARD.decode_slice(encoded, &mut seed[..]).ok();
    ensure!(
        len == Some(32),
        "expected one Base64-encoded 32-byte signing seed on stdin"
    );
    let key = SigningKey::from_bytes(&seed);
    if let Some(pinned) = trusted_key()? {
        ensure!(
            key.verifying_key() == pinned,
            "signing key does not match {KEY}"
        );
    }
    let package = package(root)?;
    let signature = key.sign(&package.message);
    let temp = root.join("release.sig.tmp");
    let mut f = fs::File::create_new(&temp)?;
    let result = f
        .write_all(&signature.to_bytes())
        .and_then(|_| f.sync_all())
        .and_then(|_| fs::rename(&temp, root.join(SIGNATURE)));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result?;
    Ok(STANDARD.encode(key.verifying_key().as_bytes()))
}
