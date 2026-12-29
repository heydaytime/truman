fn main() {
    for task in ["invoices", "itinerary", "triage"] {
        let path = format!("../dist/{task}/manifest.json");
        println!("cargo::rerun-if-changed={path}");
        let bytes = std::fs::read(&path)
            .unwrap_or_else(|err| panic!("Cannot read {path}: {err}. Restore the Linux catalog"));
        let manifest: serde_json::Value = serde_json::from_slice(&bytes)
            .expect("Invalid task manifest. Restore the Linux catalog");
        assert_eq!(
            manifest["name"], task,
            "Wrong task in {path}. Restore the Linux catalog"
        );
    }
}
