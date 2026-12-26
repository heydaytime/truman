fn main() {
    for task in ["invoices", "itinerary", "triage"] {
        let path = format!("../dist/{task}/manifest.json");
        println!("cargo::rerun-if-changed={path}");
        let bytes = std::fs::read(&path)
            .unwrap_or_else(|_| panic!("Missing {path}. Build the tasks using mobile/build.sh"));
        let manifest: serde_json::Value = serde_json::from_slice(&bytes)
            .expect("Invalid task manifest, rebuild with mobile/build.sh");
        assert_eq!(
            manifest["name"], task,
            "Wrong task in {path}. Rebuild with mobile/build.sh"
        );
    }
}
