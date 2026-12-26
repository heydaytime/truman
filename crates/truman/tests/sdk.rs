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
