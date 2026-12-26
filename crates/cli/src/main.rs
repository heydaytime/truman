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

use truman_release::{identifier, registry};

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
    truman_release::check_build(staging)?;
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
    if command.as_deref() == Some("plan") && names.is_empty() {
        use std::io::Read;
        let mut data = Vec::new();
        std::io::stdin().take(1_048_577).read_to_end(&mut data)?;
        ensure!(data.len() <= 1_048_576, "planner metadata exceeds 1 MiB");
        let request = serde_json::from_slice(&data).context("expected a plan request on stdin")?;
        let result = truman_router::planner::plan(&request).map_err(anyhow::Error::msg)?;
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }
    fs::create_dir_all("target")?;
    let lock = fs::File::create("target/truman-build.lock")?;
    lock.lock()?;
    match command.as_deref() {
        Some("verify") => {
            let (signed, paths) = match names.split_first() {
                Some((flag, rest)) if flag == "--signed" => (true, rest),
                _ => (false, names.as_slice()),
            };
            let path = match paths {
                [] => Path::new("dist"),
                [path] if !path.starts_with('-') => Path::new(path),
                _ => bail!("usage: truman verify [--signed] [directory]"),
            };
            truman_release::verify(path, signed)?;
            Ok(())
        }
        Some("sign") if names.is_empty() => {
            use std::io::{IsTerminal, Read};
            ensure!(
                !std::io::stdin().is_terminal(),
                "pipe a dedicated Base64 signing seed on stdin"
            );
            let mut input = zeroize::Zeroizing::new(String::new());
            std::io::stdin().take(128).read_to_string(&mut input)?;
            ensure!(
                input.len() < 128,
                "expected one Base64 signing seed on stdin"
            );
            let public = truman_release::sign(Path::new("dist"), input.trim_end())?;
            println!("{public}");
            Ok(())
        }
        Some("new") if names.len() == 1 => scaffold(&names[0]),
        Some("build") => {
            if names.is_empty() {
                names = vec!["invoices".into(), "itinerary".into(), "triage".into()];
            }
            build(&names)
        }
        _ => bail!(
            "usage: truman new <task> | truman build [task ...] | truman plan | truman sign | truman verify [--signed] [directory]"
        ),
    }
}
