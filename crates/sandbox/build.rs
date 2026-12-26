use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

const INTERPRETER: &str = "../../boxes/vendor/quickjs/quickjs.wasm";
const SHA256: &str = "c83c95f24e36e586da60b1bd9cec48949d772d6c2e38a4f79ea90f95fb3b205b";

fn precompile() -> Result<Vec<u8>> {
    println!("cargo:rerun-if-changed={INTERPRETER}");
    let bytes = fs::read(INTERPRETER).context("reading the vendored metered QuickJS image")?;
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == SHA256,
        "unexpected QuickJS image, verify boxes/vendor/quickjs/UPSTREAM"
    );
    let target = env::var("TARGET")?;
    let mut config = truman_engine::Engine::metered_config();
    // An explicit target disables CPU feature inference from the build host.
    config.target(&target)?;
    let compiler = wasmtime::Engine::new(&config)
        .map_err(anyhow::Error::from)
        .with_context(|| format!("creating the Wasmtime compiler for {target}"))?;
    compiler
        .precompile_module(&bytes)
        .map_err(anyhow::Error::from)
        .with_context(|| format!("precompiling the embedded QuickJS interpreter for {target}"))
}

// The browser and Rust adapters compile the same portable guest. Pull the two
// literal templates from source so building an embedded Rust app needs no Node.
fn script(path: &str, name: &str) -> String {
    println!("cargo:rerun-if-changed={path}");
    let source = std::fs::read_to_string(path).unwrap();
    let prefix = format!("const {name} = String.raw`");
    let (_, raw) = source.split_once(&prefix).expect("missing guest template");
    let (value, _) = raw.split_once('`').expect("unterminated guest template");
    value.to_owned()
}

fn main() -> Result<()> {
    let guest = script("../../boxes/src/runtime/guest.ts", "guestSource");
    let bootstrap = script("../../boxes/src/runtime/quickjs.ts", "bootstrap");
    let source = bootstrap.replace("${guestSource}", &guest);
    assert!(!source.contains("${") && source.len() > bootstrap.len());
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("guest.js"), source)?;
    fs::write(out.join("quickjs.cwasm"), precompile()?)?;
    Ok(())
}
