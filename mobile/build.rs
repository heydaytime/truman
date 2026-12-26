fn main() {
    const MANIFEST: &str = "../dist/manifest.json";
    println!("cargo::rerun-if-changed={MANIFEST}");
    let bytes = std::fs::read(MANIFEST).expect("Build the invoices task using mobile/build.sh");
    let manifest: serde_json::Value = serde_json::from_slice(&bytes)
        .expect("Invalid task manifest, rebuild with mobile/build.sh");
    assert_eq!(
        manifest["name"], "invoices",
        "Mobile bindings require the invoices task. Rebuild with mobile/build.sh"
    );
}
