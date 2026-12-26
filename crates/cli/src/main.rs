//! Build and package a set of workspace tasks for the same release.
use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::Write,
    path::Path,
    process::Command,
};

fn identifier(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && !matches!(s, "router" | "truman" | "truman_router")
}

fn checked(cmd: &mut Command) -> Result<()> {
    let status = cmd.status()?;
    ensure!(status.success(), "command failed: {cmd:?}");
    Ok(())
}

fn scaffold(name: &str) -> Result<()> {
    ensure!(identifier(name), "expected a lowercase Rust identifier");
    let task = Path::new("tasks").join(name);
    ensure!(!task.exists(), "{} already exists", task.display());
    checked(
        Command::new("cargo")
            .args(["new", "--lib", "--vcs", "none"])
            .arg(&task),
    )?;
    let mut manifest = fs::OpenOptions::new()
        .append(true)
        .open(task.join("Cargo.toml"))?;
    writeln!(
        manifest,
        r#"truman-guest = {{ path = "../../crates/guest" }}

[lib]
crate-type = ["cdylib", "rlib"]"#
    )?;
    fs::write(
        task.join("src/lib.rs"),
        r#"pub fn sum(input: Vec<u32>) -> Result<u64, String> {
    Ok(input.into_iter().map(u64::from).sum())
}

truman_guest::export!(sum);
"#,
    )?;
    fs::write(task.join("sample.json"), "[1, 2, 3]\n")?;
    checked(Command::new("cargo").args(["check", "-p", name]))?;
    Ok(())
}

fn registry(tasks: &BTreeMap<String, String>) -> String {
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

fn verify(root: &Path) -> Result<()> {
    let catalog: serde_json::Value = serde_json::from_slice(&fs::read(root.join("catalog.json"))?)?;
    let tasks: BTreeMap<String, String> = serde_json::from_value(catalog["tasks"].clone())?;
    ensure!(!tasks.is_empty(), "empty catalog");
    let mut digests = BTreeSet::new();
    let mut router_digests = BTreeSet::new();
    for (name, digest) in &tasks {
        ensure!(
            identifier(name) && digests.insert(digest),
            "invalid task or duplicate digest"
        );
        let dir = root.join(name);
        let module = fs::read(dir.join(format!("{name}.wasm")))?;
        let router = fs::read(dir.join("router.wasm"))?;
        let meta: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join("manifest.json"))?)?;
        let actual = format!("{:x}", Sha256::digest(&module));
        let router_digest = format!("{:x}", Sha256::digest(&router));
        ensure!(
            actual == *digest
                && meta["name"] == *name
                && meta["digest"] == actual
                && meta["routerDigest"] == router_digest,
            "manifest or artifact mismatch for {name}"
        );
        router_digests.insert(router_digest);
    }
    ensure!(
        router_digests.len() == 1,
        "tasks use different router builds"
    );
    ensure!(
        fs::read_to_string(root.join("registry.mjs"))? == registry(&tasks),
        "worker registry mismatch"
    );
    Ok(())
}

fn build(names: &[String]) -> Result<()> {
    let mut tasks = BTreeMap::new();
    let mut digests = BTreeSet::new();
    let mut cargo = Command::new("cargo");
    let home =
        env::var("CARGO_HOME").unwrap_or_else(|_| format!("{}/.cargo", env::var("HOME").unwrap()));
    let root = env::current_dir()?;
    // Cargo applies encoded flags only to the target for a cross build.
    let flags = format!(
        "--remap-path-prefix={home}=/cargo\x1f--remap-path-prefix={}=/src\x1f-C\x1flink-arg=--max-memory=33554432",
        root.display()
    );
    cargo.env("CARGO_ENCODED_RUSTFLAGS", flags).args([
        "build",
        "--locked",
        "--target",
        "wasm32-unknown-unknown",
        "--profile",
        "wasm",
        "-p",
        "truman-router",
    ]);
    for name in names {
        ensure!(identifier(name), "invalid task name {name}");
        cargo.args(["-p", name]);
    }
    let out = env::var_os("CARGO_TARGET_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| root.join("target"))
        .join("wasm32-unknown-unknown/wasm");
    checked(&mut cargo)?;
    let router = fs::read(out.join("truman_router.wasm"))?;
    let router_digest = format!("{:x}", Sha256::digest(&router));
    let staging = Path::new("target/package");
    if staging.exists() {
        fs::remove_dir_all(staging)?;
    }
    fs::create_dir_all(staging)?;
    for name in names {
        let wasm =
            fs::read(out.join(format!("{name}.wasm"))).context("expected cdylib task artifact")?;
        let digest = format!("{:x}", Sha256::digest(&wasm));
        ensure!(
            digests.insert(digest.clone()),
            "duplicate module for {name}"
        );
        let dir = staging.join(name);
        fs::create_dir(&dir)?;
        fs::write(dir.join(format!("{name}.wasm")), wasm)?;
        fs::write(dir.join("router.wasm"), &router)?;
        let manifest = json!({"name":name,"digest":digest,"routerDigest":router_digest});
        fs::write(dir.join("manifest.json"), manifest.to_string())?;
        tasks.insert(name.clone(), digest);
    }
    fs::write(staging.join("registry.mjs"), registry(&tasks))?;
    let catalog = json!({"tasks":tasks}).to_string();
    fs::write(staging.join("catalog.json"), &catalog)?;
    verify(staging)?;
    let old = Path::new("target/previous-package");
    if old.exists() {
        fs::remove_dir_all(old)?;
    }
    let dist = Path::new("dist");
    if dist.exists() {
        fs::rename(dist, old)?;
    }
    if let Err(error) = fs::rename(staging, dist) {
        if old.exists() {
            fs::rename(old, dist)?;
        }
        return Err(error.into());
    }
    if old.exists() {
        fs::remove_dir_all(old)?;
    }
    println!("{catalog}");
    Ok(())
}

fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    let command = args.next();
    let mut names = args.collect::<Vec<_>>();
    fs::create_dir_all("target")?;
    let lock = fs::File::create("target/truman-build.lock")?;
    lock.lock()?;
    match command.as_deref() {
        Some("verify") if names.is_empty() => verify(Path::new("dist")),
        Some("new") if names.len() == 1 => scaffold(&names[0]),
        Some("build") => {
            if names.is_empty() {
                names = vec!["invoices".into(), "itinerary".into()];
            }
            build(&names)
        }
        _ => bail!("usage: truman new <task> | truman build [task ...] | truman verify"),
    }
}
