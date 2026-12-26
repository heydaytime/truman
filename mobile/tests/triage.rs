use serde_json::{Value, json};
use std::io::ErrorKind;
use std::net::TcpListener;
use truman_mobile::{TaskClient, TrumanTask};

const EVENT: &str = "{\"status\":\"ok\",\"input\":\"private π\"}\n";

#[test]
fn no_connections_under_auto_or_explicit_placement() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let config = json!({
        "device":{"baseMs":9999},
        "remotes":[{"name":"edge","url": format!("http://{}",listener.local_addr().unwrap()),"token":"test"}]
    });
    let client = TaskClient::new(TrumanTask::Triage, config.to_string()).unwrap();
    let input = json!({"scan":EVENT}).to_string();
    let result = client.run_json(input.clone(), "auto".into()).unwrap();
    let body: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(body["decision"]["target"], "device");
    assert!(!result.contains("private"));
    assert!(client.run_json(input, "edge".into()).is_err());
    let result = client.analyze_jsonl(EVENT.repeat(101)).unwrap();
    let body: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(
        body,
        json!({
            "windows":[[100,0],[1,0]],
            "totals":{"runs":101,"failures":0,"tokens":0,"failedTokens":0},
            "shift":null
        })
    );
    assert_eq!(client.diagnostics(), "[]");
    assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
}

#[test]
fn enforce_event_limits_across_blocks() {
    let client = TaskClient::new(TrumanTask::Triage, "{}".into()).unwrap();
    let result = client.analyze_jsonl(EVENT.repeat(100_000)).unwrap();
    let body: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(body["totals"]["runs"], 100_000);
    assert_eq!(body["windows"].as_array().unwrap().len(), 1000);
    assert!(client.analyze_jsonl(EVENT.repeat(100_001)).is_err());
    for input in [
        String::new(),
        EVENT.repeat(100) + "\n",
        EVENT.repeat(100) + "private data",
    ] {
        let error = client.analyze_jsonl(input).unwrap_err().to_string();
        assert!(!error.contains("private"));
    }
}

#[test]
fn size_limit_counts_utf8_bytes() {
    let client = TaskClient::new(TrumanTask::Triage, "{}".into()).unwrap();
    let row = EVENT.trim_end();
    let exact = format!("{row}{}", " ".repeat(32 * 1024 * 1024 - row.len()));
    assert!(client.analyze_jsonl(exact.clone()).is_ok());
    let error = client.analyze_jsonl(exact + "\n").unwrap_err().to_string();
    assert!(error.contains("32 MiB"));
}
