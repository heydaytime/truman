use std::path::PathBuf;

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

fn main() {
    let guest = script("../../boxes/src/runtime/guest.ts", "guestSource");
    let bootstrap = script("../../boxes/src/runtime/quickjs.ts", "bootstrap");
    let source = bootstrap.replace("${guestSource}", &guest);
    assert!(!source.contains("${") && source.len() > bootstrap.len());
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(out.join("guest.js"), source).unwrap();
}
