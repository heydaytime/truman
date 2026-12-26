use invoices::Report;
use serde_json::json;
use std::io::{Read, Write};
use std::net::TcpListener;
use truman::{Client, Config};

const SAMPLE: &[u8] = include_bytes!("../../../examples/invoices/sample.json");

fn client(url: &str, allowed: &[&str]) -> Result<Client, String> {
    let config: Config = serde_json::from_value(json!({
        "policy":{"allowed":allowed},
        "remotes":[{"name":"private","token":"test-token","url":url,"baseMs":5}]
    }))
    .unwrap();
    Client::new(
        &json!({"name":"invoices","digest":"1".repeat(64)}).to_string(),
        config,
        invoices::execute,
    )
}

#[test]
fn local_only_never_connects_even_with_an_explicit_pin() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let app = client(
        &format!("http://{}", listener.local_addr().unwrap()),
        &["device"],
    )
    .unwrap();
    assert!(
        app.run_bytes::<Report>(SAMPLE, "private")
            .unwrap_err()
            .contains("no eligible")
    );
    let report = app.run_bytes::<Report>(SAMPLE, "auto").unwrap();
    assert_eq!(report.value.total_duplicate_cents, 100);
    assert_eq!(report.decision.target, "device");
    assert!(
        app.run_bytes::<Report>(br#"{"wrong":[]}"#, "device")
            .is_err()
    );
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn reject_unsafe_origins() {
    for url in [
        "http://example.com",
        "http://localhost.example",
        "https://x@y",
        "https://foo/path",
        "https://foo?q",
    ] {
        assert!(client(url, &["private"]).is_err());
    }
}

#[test]
fn redirects_cannot_exfiltrate_input_or_trigger_local_fallback() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = client(&url, &["private", "device"]).unwrap();
    let mock = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut buf = [0; 4096];
        let mut read = 0;
        while !buf[..read].ends_with(SAMPLE) {
            let n = socket.read(&mut buf[read..]).unwrap();
            assert!(n > 0);
            read += n;
        }
        let request = String::from_utf8_lossy(&buf[..read]).to_lowercase();
        assert!(request.contains("authorization: bearer test-token"));
        assert!(request.starts_with(&format!("post /v1/run/{} ", "1".repeat(64))));
        write!(
            socket,
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {url}/other\r\nContent-Length: 0\r\n\r\n"
        )
        .unwrap();
    });
    let err = app.run_bytes::<Report>(SAMPLE, "private").unwrap_err();
    assert!(err.contains("307"), "{err}");
    mock.join().unwrap();
}

#[test]
fn retained_client_learns_only_successes_and_keeps_work_buckets_separate() {
    let config: Config = serde_json::from_value(json!({
        "device":{"msPerUnit":100.0},
        "remotes":[{"name":"home","token":"test","url":"https://example.invalid","baseMs":1000.0}]
    }))
    .unwrap();
    let app = Client::new(
        &json!({"name":"invoices","digest":"1".repeat(64)}).to_string(),
        config,
        invoices::execute,
    )
    .unwrap();
    let destination = |units| {
        app.decide_with_work(SAMPLE.len(), "auto", units)
            .unwrap()
            .target
    };
    assert_eq!(destination(1), "device");
    assert_eq!(destination(64), "home");
    app.run_bytes_with_work::<Report>(SAMPLE, "device", 64)
        .unwrap();
    assert_eq!(destination(64), "home");
    app.run_bytes_with_work::<Report>(SAMPLE, "device", 64)
        .unwrap();
    assert_eq!(destination(64), "device");
    assert_eq!(destination(65), "home");
    assert!(
        app.run_bytes_with_work::<Report>(br#"{"wrong":[]}"#, "device", 64)
            .is_err()
    );
    assert_eq!(app.diagnostics().len(), 2);
    app.reset_history();
    assert!(app.diagnostics().is_empty());
    assert_eq!(destination(64), "home");
}

#[test]
fn transport_failure_is_observed_once_and_auth_errors_never_train() {
    for status in [503, 401] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = client(&url, &["private"]).unwrap();
        let mock = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0; 4096];
            let mut read = 0;
            while !buf[..read].ends_with(SAMPLE) {
                let n = socket.read(&mut buf[read..]).unwrap();
                assert!(n > 0);
                read += n;
            }
            write!(
                socket,
                "HTTP/1.1 {status} Failure\r\nContent-Length: 0\r\n\r\n"
            )
            .unwrap();
        });
        let err = app.run_bytes::<Report>(SAMPLE, "auto").unwrap_err();
        assert!(err.contains(&status.to_string()), "{err}");
        mock.join().unwrap();
        assert_eq!(app.diagnostics().len(), usize::from(status == 503));
        assert_eq!(app.decide(1, "auto").is_err(), status == 503);
        assert_eq!(app.decide(1, "private").unwrap().target, "private");
        assert!(app.decide(1, "device").is_err());
    }
}
